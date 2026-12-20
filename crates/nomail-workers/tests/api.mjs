import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac, createHash, createCipheriv } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { unstable_startWorker } from 'wrangler';
import { validateResponse, validateSse, protectedRoutes } from './contract.mjs';
import { testMessageCursors } from './cursor.mjs';
import { execLocalSql } from './local-d1.mjs';
import { testRawStorageUpgrade, testSummaryStorageUpgrade } from './raw-storage.mjs';

test('D1 raw storage upgrade migration', { timeout: 60_000 }, async () => {
  const state = await mkdtemp(join(tmpdir(), 'nomail-worker-raw-upgrade-'));
  try {
    await testRawStorageUpgrade(state);
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test('D1 summary storage upgrade migration', { timeout: 60_000 }, async () => {
  const state = await mkdtemp(join(tmpdir(), 'nomail-worker-summary-upgrade-'));
  try {
    await testSummaryStorageUpgrade(state);
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

async function resolveWorkerConfig(state) {
  if (process.env.NOMAIL_WORKERS_PREBUILT !== '1') {
    return 'wrangler.toml';
  }
  const workerRoot = fileURLToPath(new URL('..', import.meta.url));
  const mainPath = join(workerRoot, 'build', 'worker', 'shim.mjs');
  await access(mainPath);
  const migrationsPath = join(workerRoot, 'migrations');
  const original = await readFile(join(workerRoot, 'wrangler.toml'), 'utf8');
  const prebuilt = original
    .replace(/^main\s*=\s*"[^"]*"/m, `main = ${JSON.stringify(mainPath)}`)
    .replace(/^migrations_dir\s*=\s*"[^"]*"/m, `migrations_dir = ${JSON.stringify(migrationsPath)}`)
    .replace(/\n?\[build\]\r?\ncommand\s*=\s*"[^"]*"\r?\n?/m, '\n');
  const configPath = join(state, 'wrangler.prebuilt.toml');
  await writeFile(configPath, prebuilt);
  return configPath;
}

test('Workers API on real local D1 and Durable Objects', { timeout: 180_000 }, async () => {
  const state = await mkdtemp(join(tmpdir(), 'nomail-worker-test-'));
  let worker;
  let logs = '';
  const origin = 'http://127.0.0.1:8791';
  const relayToken = 'a'.repeat(64);
  const relayCalls = [];
  const relay = new EventEmitter();
  async function mockOutbound(request) {
    const url = new URL(request.url);
    // No request is forwarded to a real upstream, including on unexpected paths.
    if (url.origin !== 'https://push.nomail.sh' ||
        url.pathname !== '/v1/caller/deliveries' || request.method !== 'POST') {
      return new Response(null, { status: 404 });
    }
    const command = await request.json();
    relayCalls.push({
      method: request.method, path: url.pathname,
      authorization: request.headers.get('Authorization'), command,
    });
    relay.emit('delivery');
    return Response.json({ code: 0, data: {
      deliveryId: command.deliveryId, status: 'queued',
    } }, { status: 202 });
  }
  try {
    const migration = spawnSync('wrangler', ['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', state], { encoding: 'utf8', env: { ...process.env, CI: 'true' } });
    assert.equal(migration.status, 0, migration.stdout + migration.stderr);
    const workerConfig = await resolveWorkerConfig(state);
    worker = await unstable_startWorker({
      config: workerConfig,
      bindings: {
        JWT_SECRET: { type: 'secret_text', value: 'local-test-secret-never-use-in-production' },
        SECRET_ENCRYPTION_KEY: { type: 'secret_text', value: Buffer.alloc(32, 7).toString('base64') },
        NOMAIL_PUSH_TOKEN: { type: 'secret_text', value: relayToken },
      },
      dev: {
        remote: false,
        persist: state,
        watch: false,
        server: { hostname: '127.0.0.1', port: 8791 },
        structuredLogsHandler: log => { logs += JSON.stringify(log) + '\n'; },
        outboundService: mockOutbound,
      },
    });
    await worker.ready;
    async function api(method, path, body, token, expected = 200) {
      const response = await fetch(origin + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const data = await response.json();
      assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(data)}\n${logs}`);
      validateResponse(method, path, response.status, data);
      return data.data;
    }
    const loginBody = deviceId => ({ username: 'admin', password: 'password123', deviceId, platform: 'ios', deviceType: 'phone' });
    assert.deepEqual(await api('GET', '/api/auth/setup'), { initialized: false });
    await api('POST', '/api/auth/login', loginBody('a'), undefined, 401);
    assert.deepEqual(await api('GET', '/api/auth/setup'), { initialized: false });
    for (const body of [{}, { username: '', password: 'password123' },
      { username: 'admin', password: 'short1' }, { username: 'admin', password: 'password' },
      { username: 'admin', password: 'a1' + 'x'.repeat(71) }]) {
      await api('POST', '/api/auth/setup', body, undefined, 400);
    }
    assert.deepEqual(await api('GET', '/api/auth/setup'), { initialized: false });
    const setups = await Promise.all(Array.from({ length: 4 }, () => fetch(origin + '/api/auth/setup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'password123' }),
    })));
    assert.deepEqual(setups.map(r => r.status).sort(), [200, 409, 409, 409]);
    for (const response of setups) validateResponse('POST', '/api/auth/setup', response.status, await response.json());
    assert.deepEqual(await api('GET', '/api/auth/setup'), { initialized: true });
    await api('POST', '/api/auth/setup', { username: 'other', password: 'password456' }, undefined, 409);
    await api('GET', '/api/health');
    for (const name of ['X-NoMail-Title', 'X-Unknown', 'Authorization']) {
      for (const value of ['é', Buffer.from('中文', 'utf8').toString('latin1')]) {
        const response = await fetch(origin + '/api/health', { headers: { [name]: value } });
        assert.equal(response.status, 200);
        validateResponse('GET', '/api/health', 200, await response.json());
      }
    }
    await api('GET', '/api/unknown', undefined, undefined, 404);
    await api('POST', '/api/health', {}, undefined, 404);
    await api('GET', '/api/messages/batch', undefined, undefined, 404);
    for (const route of protectedRoutes()) await api(route.method, route.path, undefined, undefined, 401);
    await api('GET', '/api/messages', undefined, undefined, 401);
    await api('GET', '/api/webhook/configs/0', undefined, undefined, 401);
    await api('PATCH', '/api/messages/not-a-uuid', {}, undefined, 401);
    await api('PATCH', '/api/webhook/configs/bad', {}, 'invalid', 401);
    await api('POST', '/api/auth/login', { ...loginBody('a'), password: 'wrong' }, undefined, 401);
    const login = await api('POST', '/api/auth/login', loginBody('a'));
    let token = login.accessToken;
    const blockedRawHeaders = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'api-key', 'x-auth-token', 'x-csrf-token', 'x-xsrf-token', 'cf-access-jwt-assertion', 'x-forwarded-access-token', 'x-nomail-signature', 'x-hub-signature', 'x-hub-signature-256', 'x-gitea-signature', 'x-gitlab-token', 'webhook-signature', 'stripe-signature', 'x-slack-signature', 'x-lark-signature', 'x-feishu-signature', 'x-telegram-bot-api-secret-token', 'x-shopify-hmac-sha256', 'x-apple-signature', 'x-email-platform-signature']);
    async function inspectRaw(path) {
      const response = await fetch(origin + path + '/raw', { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(response.status, 200);
      assert.match(response.headers.get('Content-Type'), /application\/json/);
      const envelope = await response.json();
      validateResponse('GET', path + '/raw', 200, envelope);
      assert.equal(envelope.code, 0);
      assert.equal(envelope.msg, 'success');
      const original = envelope.data;
      assert.deepEqual(Object.keys(original).sort(), ['contentType', 'header', 'payload']);
      assert.equal(typeof original.payload, 'string');
      assert.equal(typeof original.contentType, 'string');
      assert.ok(Array.isArray(original.header));
      assert.ok(original.header.every(h => !blockedRawHeaders.has(h.name.toLowerCase())));
      assert.ok(!JSON.stringify(original.header).includes('raw-private-credential'));
      return original;
    }
    for (const [path, body, contentType, status, message] of [
      ['/api/webhook/configs/bad', '{', 'application/json', 400, 'invalid webhook config id'],
      ['/api/webhook/configs/0/enabled', '{}', 'text/plain', 400, 'invalid webhook config id'],
      ['/api/messages/not-a-uuid', '{', 'text/plain', 400, 'invalid message id'],
      ['/api/messages/not-a-uuid', 'x'.repeat(4 * 1024 * 1024 + 1), 'application/json', 413, 'request body too large'],
    ]) {
      const response = await fetch(origin + path, { method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': contentType }, body });
      const failure = await response.json();
      assert.equal(response.status, status, `${path}: ${JSON.stringify(failure)}`);
      assert.equal(failure.code, status);
      assert.equal(failure.msg, message);
      assert.equal(failure.data, null);
    }
    assert.deepEqual(login.user, { id: 1, username: 'admin' });
    assert.deepEqual(await api('GET', '/api/auth/account', undefined, token), login.user);
    const signedGeneric = secret => ({ provider: 'generic', credentials: { type: 'hmacSha256', secret } });
    const anonymousGeneric = { provider: 'generic', credentials: { type: 'none' } };
    const config = await api('POST', '/api/webhook/configs/', { name: 'Monitor', platform: signedGeneric('test-webhook-secret') }, token);
    const configPath = `/api/webhook/configs/${config.id}`;
    assert.equal((await api('GET', configPath, undefined, token)).name, 'Monitor');
    assert.equal((await api('GET', `/api/webhook/configs/%2B${config.id}`, undefined, token)).id, config.id);
    await api('PATCH', configPath, { name: 'Updated' }, token);
    function localSql(command) {
      return execLocalSql(state, command);
    }
    const messageColumns = localSql('PRAGMA table_info(notify_messages);').map(c => c.name);
    assert.ok(messageColumns.includes('raw_headers'));
    assert.ok(!messageColumns.includes('platform_data'));
    assert.equal(config.enabled, true);
    assert.match(config.key, /^[0-9a-f]{32}$/);
    assert.equal(config.secret, undefined);
    assert.equal(config.encryptedSecret, undefined);
    for (let i = 0; i < 6; i++) {
      await Promise.all([
        api('PATCH', configPath, { name: `Name ${i}` }, token),
        api('PATCH', configPath, { description: `Description ${i}` }, token),
      ]);
      const current = await api('GET', configPath, undefined, token);
      assert.equal(current.name, `Name ${i}`);
      assert.equal(current.description, `Description ${i}`);
      assert.equal(current.key, config.key);
       assert.deepEqual(current.platform, config.platform);
    }
    const beforeConfigNoop = localSql(`SELECT * FROM webhook_configs WHERE id=${config.id};`)[0];
    for (const field of ['name', 'platform', 'description', 'provider', 'source', 'secret']) {
      await api('PATCH', configPath, { [field]: null }, token, 400);
      await api('POST', '/api/webhook/configs', { name: 'Invalid', platform: anonymousGeneric, [field]: null }, token, 400);
    }
    for (const input of [{}, [], ['Name', 'generic'], { name: 'Missing' }, { provider: 'generic' }, { name: '', provider: 'generic' }, { name: 'Name', provider: '' }]) {
      await api('POST', '/api/webhook/configs', input, token, 400);
    }
    assert.equal(localSql('SELECT COUNT(*) AS count FROM webhook_configs;')[0].count, 1);
    for (const platform of [
      { provider: 'mailflare', credentials: { secret: 'valid', unknown: true } },
      { provider: 'gitea', credentials: { secret: 'valid', unknown: true } },
      { provider: 'appstoreconnect', credentials: { secret: 'valid', privateKey: 'wrong-credential' } },
      { provider: 'github', credentials: { secret: 'valid', unknown: true } },
      { provider: 'github', credentials: ['positional-secret'] },
      ['github', { secret: 'positional-secret' }],
      { provider: 'generic', credentials: { type: 'none', secret: 'must-not-be-ignored' } },
      { provider: 'telegram', credentials: { secretToken: 'invalid:bot-token' } },
      { provider: 'gitlab', credentials: { type: 'signingToken', signingToken: 'whsec_!' } },
      { provider: 'stripe', credentials: { signingSecrets: [] } },
    ]) await api('POST', '/api/webhook/configs', { name: 'Rejected', platform }, token, 400);
    await api('PATCH', configPath, {}, token);
    await api('PATCH', configPath, { name: '', source: '', secret: '', provider: '', description: '' }, token, 400);
    await api('PATCH', configPath, { provider: 'unsupported' }, token, 400);
    assert.deepEqual(localSql(`SELECT * FROM webhook_configs WHERE id=${config.id};`)[0], beforeConfigNoop);
    assert.notEqual(beforeConfigNoop.encrypted_platform, 'test-webhook-secret');
    assert.equal(config.source, undefined);
    assert.equal(config.platform.credentials, undefined);
    // Signed deliveries below verify the freshly encrypted credential remains usable.
    await api('PATCH', configPath, { platform: signedGeneric('test-webhook-secret') }, token);
    const afterSecret = localSql(`SELECT * FROM webhook_configs WHERE id=${config.id};`)[0];
    assert.notEqual(afterSecret.encrypted_platform, beforeConfigNoop.encrypted_platform);
    assert.equal(afterSecret.key, beforeConfigNoop.key);
    assert.equal(afterSecret.created_at, beforeConfigNoop.created_at);
    await api('PATCH', configPath, { name: 'Updated' }, token);
    assert.equal((await api('GET', '/api/webhook/configs?page=9007199254740994&pageSize=1', undefined, token)).items.length, 0);
    await api('GET', '/api/webhook/configs?page=9223372036854775807&pageSize=100', undefined, token, 400);
    const disposable = await api('POST', '/api/webhook/configs', { name: 'Disposable', platform: anonymousGeneric }, token);
    const anonymousCiphertext = localSql(`SELECT encrypted_platform FROM webhook_configs WHERE id=${disposable.id};`)[0].encrypted_platform;
    const disposablePath = `/api/webhook/configs/${disposable.id}`;
    assert.equal((await api('PATCH', disposablePath + '/enabled', { enabled: false }, token)).enabled, false);
    assert.equal((await api('PATCH', disposablePath + '/enabled', { enabled: true }, token)).enabled, true);
    localSql(`UPDATE webhook_configs SET encrypted_platform='sensitive-error-probe' WHERE id=${disposable.id};`);
    // An internal credential decoding error stays generic in the real runtime,
    // including its logs; ordinary API error statuses retain their contract.
    await api('POST', disposable.url, { title: 'error probe' }, undefined, 500);
    assert.ok(!logs.includes('sensitive-error-probe'));
    await api('DELETE', disposablePath, undefined, token);
    const deletedConfig = localSql(`SELECT * FROM webhook_configs WHERE id=${disposable.id};`)[0];
    assert.equal(deletedConfig.deleted_at, deletedConfig.updated_at);
    await api('PATCH', disposablePath, { name: 'revived' }, token, 404);
    await api('PATCH', disposablePath + '/enabled', { enabled: true }, token, 404);
    await api('DELETE', disposablePath, undefined, token, 404);
    await api('GET', disposablePath, undefined, token, 404);
    assert.deepEqual(localSql(`SELECT * FROM webhook_configs WHERE id=${disposable.id};`)[0], deletedConfig);
    const streamResponse = await fetch(origin + '/api/messages/stream', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(streamResponse.status, 200, logs);
    const reader = streamResponse.body.getReader();
    const decoder = new TextDecoder();
    const readyEvent = decoder.decode((await reader.read()).value);
    assert.match(readyEvent, /event: ready/);
    validateSse(readyEvent);
    async function receive(payload, expected = 200) {
      const raw = JSON.stringify(payload);
      const signature = 'sha256=' + createHmac('sha256', 'test-webhook-secret').update(raw).digest('hex');
      const response = await fetch(origin + config.url, { method: 'POST', body: raw, headers: { 'X-NoMail-Signature': signature, 'Content-Type': 'application/json' } });
      const result = await response.json();
      assert.equal(response.status, expected, JSON.stringify(result) + logs);
      validateResponse('POST', config.url, response.status, result);
      return result.data;
    }
    const registration = '/api/device/push/token';
    const pushPreferences = '/api/device/push/preferences';
    const allLevels = { low: true, normal: true, high: true, urgent: true };
    assert.deepEqual(config.pushPolicy, allLevels);
    assert.deepEqual(await api('GET', pushPreferences, undefined, token), { enabled: false });
    await api('PUT', pushPreferences, { low: false }, token, 400);
    await api('PUT', pushPreferences, { enabled: true, ...allLevels }, token, 400);
    const preferences = { enabled: true };
    await api('PUT', pushPreferences, preferences, token);
    assert.deepEqual(await api('GET', pushPreferences, undefined, token), preferences);
    const otherDevice = (await api('POST', '/api/auth/login', loginBody('push-second-device'))).accessToken;
    assert.deepEqual(await api('GET', pushPreferences, undefined, otherDevice), { enabled: false });
    await api('PATCH', configPath, { pushPolicy: null }, token, 400);
    await api('PATCH', configPath, { pushPolicy: { low: false } }, token, 400);
    const pushPolicy = { ...allLevels, low: false };
    assert.deepEqual((await api('PATCH', configPath, { pushPolicy }, otherDevice)).pushPolicy, pushPolicy);
    assert.deepEqual((await api('GET', configPath, undefined, token)).pushPolicy, pushPolicy);
    await api('DELETE', '/api/device/push-second-device', undefined, token);
    await api('PUT', registration, { deviceToken: 'ABCDEF' }, token, 400);
    await api('PUT', registration, { channel: 'apns', token: 'ABCDEF' }, token, 400);
    await api('PUT', registration, { channel: 'ios', deviceToken: 'ABCDEF' }, token, 400);
    await api('PUT', registration, { channel: 'apns', deviceToken: 'abc' }, token, 400);
    await api('PUT', registration, { channel: 'fcm', deviceToken: 'bad token' }, token, 400);
    await api('PUT', registration, { channel: 'apns', deviceToken: 'ABCDEF' }, token);
    const [oldTarget] = localSql('SELECT channel, token, version FROM push_targets;');
    assert.equal(oldTarget.channel, 'apns');
    assert.equal(oldTarget.token, 'abcdef');
    await api('PUT', registration, { channel: 'fcm', deviceToken: oldTarget.token }, token);
    const [newTarget] = localSql('SELECT channel, token, version FROM push_targets;');
    assert.equal(newTarget.channel, 'fcm');
    assert.equal(newTarget.token, oldTarget.token);
    assert.notEqual(newTarget.version, oldTarget.version);
    await api('PUT', registration, { channel: 'fcm', deviceToken: 'AbCd:XYZ_-012' }, token);
    const delivered = once(relay, 'delivery', { signal: AbortSignal.timeout(12_000) });
    const [created] = await Promise.all([
      receive({ id: 'event-1', title: 'Disk', content: 'hello\n 世界', level: 'urgent' }),
      delivered,
    ]);
    assert.equal(created.duplicate, false);
    assert.deepEqual(relayCalls, [{
      method: 'POST',
      path: '/v1/caller/deliveries',
      authorization: `Bearer ${relayToken}`,
      command: {
        deliveryId: relayCalls[0].command.deliveryId, messageId: created.messageId,
        notification: { title: 'NoMail: Disk', body: 'hello 世界' },
        target: { channel: 'fcm', token: 'AbCd:XYZ_-012' },
      },
    }]);
    assert.match(relayCalls[0].command.deliveryId, /^[0-9a-f-]{36}$/);
    const pushJobs = localSql('SELECT delivery_id, message_id FROM push_jobs;');
    assert.deepEqual(pushJobs, [{ delivery_id: relayCalls[0].command.deliveryId.replaceAll('-', ''), message_id: created.messageId }]);
    assert.equal((await receive({ id: 'event-1', title: 'Replay' })).duplicate, true);
    assert.deepEqual(localSql('SELECT delivery_id, message_id FROM push_jobs;'), pushJobs);
    await api('DELETE', registration, undefined, token);
    assert.match(created.messageId, /^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    const createdEvent = decoder.decode((await reader.read()).value);
    assert.match(createdEvent, /event: message.created/);
    validateSse(createdEvent);
    const createdDetail = await api('GET', `/api/messages/${created.messageId}`, undefined, token);
    assert.equal(createdEvent, `id: ${created.messageId}\nevent: message.created\ndata: ${JSON.stringify({ id: created.messageId, receivedAt: createdDetail.createdAt })}\n\n`);
    assert.equal(createdDetail.content, undefined);
    assert.equal(createdDetail.source, undefined);
    assert.equal(createdDetail.platformData.event.payload.content, 'hello\n 世界');
    await reader.cancel();
    const duplicates = await Promise.all(Array.from({ length: 5 }, () => receive({ id: 'event-1', title: 'Disk' })));
    assert.ok(duplicates.every(item => item.duplicate && item.messageId === created.messageId));
    const list = await api('GET', '/api/messages?query=%E4%B8%96%E7%95%8C&status=unread&level=urgent&pinned=false', undefined, token);
    assert.equal(list.total, 1);
    assert.equal(list.items[0].summary, 'hello 世界');
    assert.equal(list.items[0].source, undefined);
    assert.equal(localSql(`SELECT summary FROM notify_messages WHERE id='${created.messageId}';`)[0].summary, 'hello 世界');
    const normalizedList = await api('GET', '/api/messages?query=%20%E4%B8%96%E7%95%8C%20&status=%20unread%20&level=URGENT&pinned=F&page=1&pageSize=100', undefined, token);
    assert.equal(normalizedList.total, 1);
    assert.equal(normalizedList.page, 1);
    assert.equal(normalizedList.pageSize, 100);
    await api('GET', '/api/messages?page=0', undefined, token, 400);
    await api('GET', '/api/webhook/configs?pageSize=101', undefined, token, 400);
    for (const [content, expected] of [
      ['中'.repeat(30), '中'.repeat(30)],
      ['😀'.repeat(31), '😀'.repeat(29) + '…'],
      [' \n\t ', 'Cannot parse message content'],
      [42, 'Cannot parse message content'],
      [null, 'Cannot parse message content'],
    ]) {
      const item = await receive({ title: 'Summary boundary', source: 'native source', content });
      const detailPath = `/api/messages/${item.messageId}`;
      const detail = await api('GET', detailPath, undefined, token);
      assert.equal(detail.source, undefined);
      assert.equal(detail.content, undefined);
      assert.equal(detail.platformData.event.payload.source, 'native source');
      const stored = localSql(`SELECT summary FROM notify_messages WHERE id='${item.messageId}';`)[0];
      assert.equal(stored.summary, expected);
      assert.ok(Array.from(stored.summary).length <= 30);
      assert.deepEqual(JSON.parse((await inspectRaw(detailPath)).payload), { title: 'Summary boundary', source: 'native source', content });
      localSql(`UPDATE notify_messages SET raw_payload='{invalid' WHERE id='${item.messageId}';`);
      const previews = await api('GET', '/api/messages?query=Summary%20boundary', undefined, token);
      assert.equal(previews.items.find(row => row.id === item.messageId).summary, expected);
      const cursor = await api('GET', '/api/messages/cursor?query=Summary%20boundary', undefined, token);
      assert.equal(cursor.items.find(row => row.id === item.messageId).summary, expected);
      await api('DELETE', detailPath, undefined, token);
    }
    await testMessageCursors(api, localSql, token);
    const path = `/api/messages/${created.messageId}`;
    assert.equal((await api('PATCH', path, { status: 'read', pinned: true }, token)).pinned, true);
    assert.equal((await api('GET', '/api/messages/unread-count', undefined, token)).count, 0);
    assert.equal((await api('POST', '/api/messages/batch', { ids: [created.messageId, created.messageId], action: 'mark_unread' }, token)).affected, 1);
    assert.equal((await api('GET', path, undefined, token)).readAt, null);
    const raw = await inspectRaw(path);
    assert.equal(raw.contentType, 'application/json');
    assert.equal(JSON.parse(raw.payload).id, 'event-1');
    await api('GET', '/api/messages?from=bad', undefined, token, 400);
    await api('DELETE', path, undefined, token);
    assert.equal((await receive({ id: 'event-1', title: 'deleted' })).messageId, created.messageId);
    await receive({ title: 'no ID' });
    await receive({ title: 'no ID' });
    assert.equal((await api('GET', '/api/messages', undefined, token)).total, 2);
    const stateMessage = await receive({ id: 'state-test', title: 'State', content: 'body', level: 'high', extra: { keep: true } });
    const stateSecond = await receive({ id: 'state-second', title: 'Second' });
    const statePath = `/api/messages/${stateMessage.messageId}`;
    const stateSnapshot = await api('GET', statePath, undefined, token);
    for (let i = 0; i < 6; i++) {
      await api('PATCH', statePath, { status: 'unread', pinned: false }, token);
      await Promise.all([
        api('PATCH', statePath, { status: 'read' }, token),
        api('PATCH', statePath, { pinned: true }, token),
      ]);
      const current = await api('GET', statePath, undefined, token);
      assert.equal(current.status, 'read');
      assert.equal(current.pinned, true);
      assert.equal(typeof current.readAt, 'string');
      for (const field of ['title', 'level', 'provider', 'metadata', 'platformData', 'createdAt', 'expireAt']) assert.deepEqual(current[field], stateSnapshot[field]);
      const pinOnly = await api('PATCH', statePath, { pinned: false, level: 'urgent' }, token);
      assert.equal(pinOnly.readAt, current.readAt);
      assert.equal(pinOnly.level, 'high');
    }
    const boundaryIds = [stateMessage.messageId, ...Array.from({ length: 99 }, (_, i) => `00000000-0000-0000-0000-${(i + 1).toString(16).padStart(12, '0')}`)];
    assert.equal((await api('POST', '/api/messages/batch', { ids: boundaryIds, action: 'pin' }, token)).affected, 1);
    const invalidBefore = localSql(`SELECT * FROM notify_messages WHERE id='${stateMessage.messageId}';`)[0];
    localSql(`UPDATE notify_messages SET provider='telegram' WHERE id='${stateMessage.messageId}';`);
    const invalidProjection = await api('GET', statePath, undefined, token);
    assert.equal(invalidProjection.platformData, null);
    assert.equal(typeof invalidProjection.platformDataError, 'string');
    const updatedWithoutModel = await api('PATCH', statePath, { pinned: !invalidBefore.pinned, status: 'unread' }, token);
    assert.equal(updatedWithoutModel.platformData, null);
    assert.equal(updatedWithoutModel.pinned, !Boolean(invalidBefore.pinned));
    assert.equal(updatedWithoutModel.status, 'unread');
    assert.equal(localSql(`SELECT raw_payload FROM notify_messages WHERE id='${stateMessage.messageId}';`)[0].raw_payload, invalidBefore.raw_payload);
    assert.equal(JSON.parse((await inspectRaw(statePath)).payload).extra.keep, true);
    localSql(`UPDATE notify_messages SET provider='generic' WHERE id='${stateMessage.messageId}';`);
    localSql(`UPDATE notify_messages SET raw_payload=' {not JSON',content_type='application/custom; version=1' WHERE id='${stateMessage.messageId}';`);
    const opaqueStored = await inspectRaw(statePath);
    assert.equal(opaqueStored.payload, ' {not JSON');
    assert.equal(opaqueStored.contentType, 'application/custom; version=1');
    const storedHeaderExtras = [{ name: 'x-stored', value: ' value ', encoding: null, future: { keep: [] } }];
    localSql(`UPDATE notify_messages SET raw_headers='${JSON.stringify(storedHeaderExtras)}' WHERE id='${stateMessage.messageId}';`);
    assert.deepEqual((await inspectRaw(statePath)).header, storedHeaderExtras);
    localSql(`UPDATE notify_messages SET raw_headers='${invalidBefore.raw_headers.replaceAll("'", "''")}' WHERE id='${stateMessage.messageId}';`);
    localSql(`UPDATE notify_messages SET raw_payload='${invalidBefore.raw_payload.replaceAll("'", "''")}',content_type='${invalidBefore.content_type.replaceAll("'", "''")}' WHERE id='${stateMessage.messageId}';`);
    const beforeBadBatch = await api('GET', statePath, undefined, token);
    for (const body of [{ ids: [stateMessage.messageId, 'invalid'], action: 'unpin' }, { ids: Array(101).fill(stateMessage.messageId), action: 'unpin' }, { ids: [], action: 'pin' }, { ids: [stateMessage.messageId], action: 'invalid' }, { ids: null, action: 'pin' }, { ids: [stateMessage.messageId], action: null }]) await api('POST', '/api/messages/batch', body, token, 400);
    assert.deepEqual(await api('GET', statePath, undefined, token), beforeBadBatch);
    assert.equal((await api('GET', '/api/messages?page=9007199254740994&pageSize=1', undefined, token)).items.length, 0);
    // A second owner is seeded through local admin SQL, not a public signup API.
    // This uses the isolated test DB and never touches any remote/user database.
    localSql(`INSERT INTO users(username,password_hash,created_at,updated_at) VALUES ('scope-other','not-used',strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now')); INSERT INTO webhook_configs(user_id,name,key,provider,encrypted_platform,enabled,created_at,updated_at) SELECT id,'Foreign','foreign-scope-key','generic','${anonymousCiphertext}',1,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM users WHERE username='scope-other';`);
    const foreignConfig = localSql("SELECT * FROM webhook_configs WHERE key='foreign-scope-key';")[0];
    const foreignConfigPath = `/api/webhook/configs/${foreignConfig.id}`;
    await api('GET', foreignConfigPath, undefined, token, 404);
    await api('PATCH', foreignConfigPath, { name: 'stolen' }, token, 404);
    await api('PATCH', foreignConfigPath + '/enabled', { enabled: false }, token, 404);
    await api('DELETE', foreignConfigPath, undefined, token, 404);
    assert.deepEqual(localSql("SELECT * FROM webhook_configs WHERE key='foreign-scope-key';")[0], foreignConfig);
    await api('PATCH', '/api/auth/account', { currentPassword: 'password123', username: 'scope-other' }, token, 409);
    assert.equal((await api('GET', '/api/auth/account', undefined, token)).username, 'admin');
    const foreign = await api('POST', '/api/webhook/foreign-scope-key', { id: 'foreign', title: 'Other owner' });
    const foreignPath = `/api/messages/${foreign.messageId}`;
    await api('GET', foreignPath, undefined, token, 404);
    await api('GET', foreignPath + '/raw', undefined, token, 404);
    await api('PATCH', foreignPath, { pinned: true }, token, 404);
    await api('DELETE', foreignPath, undefined, token, 404);
    const scopedBatch = await api('POST', '/api/messages/batch', { ids: [stateMessage.messageId, stateMessage.messageId, stateSecond.messageId, foreign.messageId, created.messageId], action: 'mark_read' }, token);
    assert.equal(scopedBatch.affected, 2);
    assert.equal((await api('GET', statePath, undefined, token)).readAt, (await api('GET', `/api/messages/${stateSecond.messageId}`, undefined, token)).readAt);
    const foreignRow = localSql(`SELECT status,pinned FROM notify_messages WHERE id='${foreign.messageId}';`)[0];
    assert.equal(foreignRow.status, 'unread');
    assert.equal(foreignRow.pinned, 0);
    for (const [body, contentType] of [['{', 'application/json'], ['{}', 'text/plain']]) {
      const response = await fetch(origin + configPath, { method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': contentType }, body });
      assert.equal(response.status, 400);
      validateResponse('PATCH', configPath, response.status, await response.json());
    }
    const plain = ' plain text\n 世界 \n';
    const beforeOpaqueHeaders = localSql('SELECT COUNT(*) AS count FROM notify_messages;')[0].count;
    for (const name of ['X-NoMail-Title', 'X-Unknown', 'Authorization']) {
      const response = await fetch(origin + config.url, { method: 'POST', body: plain, headers: {
        'Content-Type': 'text/plain',
        'X-NoMail-Signature': 'sha256=' + createHmac('sha256', 'test-webhook-secret').update(plain).digest('hex'),
        [name]: 'é',
      } });
      assert.equal(response.status, 200);
      const accepted = await response.json();
      validateResponse('POST', config.url, 200, accepted);
      const original = await inspectRaw(`/api/messages/${accepted.data.messageId}`);
      // The runtime can expose UTF-8 wire bytes through a Latin-1 string. Raw
      // preserves that runtime-visible value, not a guessed character decoding.
      if (!blockedRawHeaders.has(name.toLowerCase())) assert.ok(original.header.some(h => h.name.toLowerCase() === name.toLowerCase() && /[^\x00-\x7f]/.test(h.value)), JSON.stringify(original.header));
      assert.deepEqual(JSON.parse(localSql(`SELECT raw_headers FROM notify_messages WHERE id='${accepted.data.messageId}';`)[0].raw_headers), original.header);
      const detail = await api('GET', `/api/messages/${accepted.data.messageId}`, undefined, token);
      assert.equal(detail.platformData.event.header.title, undefined);
    }
    assert.equal(localSql('SELECT COUNT(*) AS count FROM notify_messages;')[0].count, beforeOpaqueHeaders + 3);
    const plainResponse = await fetch(origin + config.url, { method: 'POST', body: plain, headers: { 'Content-Type': 'text/plain', 'X-NoMail-Title': 'Plain', 'X-NoMail-Level': 'high', 'X-NoMail-Signature': 'sha256=' + createHmac('sha256', 'test-webhook-secret').update(plain).digest('hex'), 'Authorization': 'Bearer raw-private-credential', 'Cookie': 'session=raw-private-credential', 'X-Raw-Unknown': 'retained', 'X-Raw-Empty': '' } });
    const plainAck = await plainResponse.json();
    assert.equal(plainResponse.status, 200);
    validateResponse('POST', config.url, 200, plainAck);
    const plainRaw = await inspectRaw(`/api/messages/${plainAck.data.messageId}`);
    assert.equal(plainRaw.contentType, 'text/plain');
    assert.equal(plainRaw.payload, plain);
    const storedPlain = localSql(`SELECT raw_payload,content_type FROM notify_messages WHERE id='${plainAck.data.messageId}';`)[0];
    assert.equal(storedPlain.raw_payload, plain);
    assert.equal(storedPlain.content_type, 'text/plain');
    assert.equal(plainRaw.payload, storedPlain.raw_payload);
    assert.equal(plainRaw.contentType, storedPlain.content_type);
    assert.ok(plainRaw.header.some(h => h.name.toLowerCase() === 'x-raw-unknown' && h.value === 'retained'));
    assert.ok(plainRaw.header.some(h => h.name.toLowerCase() === 'x-raw-empty' && h.value === ''));
    for (const level of ['low', 'normal', 'high', 'urgent']) {
      const received = await receive({ id: `priority-${level}`, title: `Priority ${level}`, level });
      const detail = await api('GET', `/api/messages/${received.messageId}`, undefined, token);
      assert.equal(detail.level, level);
      assert.equal(Date.parse(detail.expireAt) - Date.parse(detail.createdAt), 3 * 86_400_000);
      const filtered = await api('GET', `/api/messages?level=${level}`, undefined, token);
      assert.ok(filtered.items.some(item => item.id === received.messageId));
      assert.ok(filtered.items.every(item => item.level === level));
    }
    for (const oldLevel of ['success', 'warning', 'critical', 'error']) {
      await api('GET', `/api/messages?level=${oldLevel}`, undefined, token, 400);
    }
    // A message keeps common fields, structured platform details and raw content
    // together, while NoMail state changes independently.
    const github = await api('POST', '/api/webhook/configs', { name: 'GitHub', platform: { provider: 'github', credentials: { secret: 'github-secret' } } }, token);
    async function githubReceive(payload, event, delivery) {
      const raw = JSON.stringify(payload);
      const signature = 'sha256=' + createHmac('sha256', 'github-secret').update(raw).digest('hex');
      const response = await fetch(origin + github.url, { method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': event, 'X-GitHub-Delivery': delivery, 'X-Hub-Signature-256': signature } });
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result) + logs);
      validateResponse('POST', github.url, response.status, result);
      return result.data;
    }
    const comment = { action: 'created', repository: { id: 1, full_name: 'owner/repo', private: true, created_at: '2026-01-01T00:00:00Z' },
      issue: { id: 2, number: 123, title: 'Login failure', body: 'Detailed issue', labels: [{ id: 3, name: 'bug', color: 'ff0000' }], assignees: [{ id: 4, login: 'bob', type: 'User' }], pull_request: { html_url: 'https://example.com/pull/123' } },
      comment: { id: 456, body: 'Reply text', user: { id: 4, login: 'bob' }, created_at: '2000-01-01T00:00:00Z', updated_at: '2000-01-02T00:00:00Z' },
      custom: { not_in_summary: true } };
    const longId = 'x'.repeat(300) + 'a';
    const reply = await githubReceive(comment, 'issue_comment', longId);
    const otherReply = await githubReceive(comment, 'issue_comment', 'x'.repeat(300) + 'b');
    assert.equal(reply.duplicate, false);
    assert.equal(otherReply.duplicate, false);
    assert.notEqual(reply.messageId, otherReply.messageId);
    assert.equal((await githubReceive(comment, 'issue_comment', longId)).messageId, reply.messageId);
    const replyPath = `/api/messages/${reply.messageId}`;
    const before = await api('GET', replyPath, undefined, token);
    assert.equal(before.level, 'normal');
    assert.equal(before.provider, 'github');
    assert.equal(before.metadata.eventType, 'issue_comment');
    assert.equal(before.metadata.deduplicationKey.value, longId);
    assert.equal(before.platformData.event.payload.issue.number, 123);
    assert.equal(before.platformData.event.payload.issue.id, 2);
    assert.equal(before.platformData.event.payload.issue.assignees[0].type, 'User');
    assert.equal(before.platformData.event.payload.issue.pull_request.html_url, 'https://example.com/pull/123');
    assert.equal(before.platformData.event.payload.repository.private, true);
    assert.equal(before.platformData.event.payload.repository.created_at, '2026-01-01T00:00:00Z');
    assert.equal(before.platformData.event.payload.comment.updated_at, '2000-01-02T00:00:00Z');
    assert.equal(before.platformData.event.payload.issue.labels[0].name, 'bug');
    assert.equal(before.platformData.event.payload.comment.user.login, 'bob');
    assert.notEqual(before.createdAt, comment.comment.created_at);
    const after = await api('PATCH', replyPath, { status: 'read', pinned: true }, token);
    assert.deepEqual(after.platformData, before.platformData);
    assert.deepEqual(after.metadata, before.metadata);
    assert.equal(after.createdAt, before.createdAt);
    assert.equal(after.pinned, true);
    const original = await inspectRaw(replyPath);
    assert.deepEqual(JSON.parse(original.payload), comment);
    const build = await githubReceive({ action: 'completed', workflow_run: { id: 10, name: 'CI', status: 'completed', conclusion: 'failure', head_branch: 'main', run_number: 11, display_title: 'Build PR', run_attempt: 2, actor: { id: 4, login: 'bob' } } }, 'workflow_run', 'ci-failure');
    const buildDetail = await api('GET', `/api/messages/${build.messageId}`, undefined, token);
    assert.equal(buildDetail.level, 'normal');
    assert.equal(buildDetail.platformData.event.payload.workflow_run.run_attempt, 2);
    assert.equal(buildDetail.platformData.event.payload.workflow_run.actor.id, 4);
    assert.equal(buildDetail.platformData.event.payload.workflow_run.conclusion, 'failure');
    assert.equal(buildDetail.platformData.event.payload.workflow_run.head_branch, 'main');
    assert.equal(Date.parse(buildDetail.expireAt) - Date.parse(buildDetail.createdAt), 3 * 86_400_000);
    await api('PATCH', `/api/webhook/configs/${github.id}`, { platform: signedGeneric('github-secret') }, token);
    const genericRaw = JSON.stringify({ id: longId, title: 'same value, different scope' });
    const genericResult = await fetch(origin + github.url, { method: 'POST', body: genericRaw, headers: { 'Content-Type': 'application/json', 'X-NoMail-Signature': 'sha256=' + createHmac('sha256', 'github-secret').update(genericRaw).digest('hex') } });
    const scoped = (await genericResult.json()).data;
    assert.equal(genericResult.status, 200);
    assert.equal(scoped.duplicate, false);
    const historical = await api('GET', replyPath, undefined, token);
    assert.equal(historical.provider, 'github');
    assert.deepEqual(historical.platformData, before.platformData);
    const feishu = await api('POST', '/api/webhook/configs', { name: 'Feishu', platform: { provider: 'feishu', credentials: { verificationToken: 'feishu-token' } } }, token);
    const feishuPayload = { schema: '2.0', header: { token: 'feishu-token', event_id: 'f-1', event_type: 'im.message.receive_v1' }, event: { sender: { sender_id: { open_id: 'user-open-id' }, sender_type: 'user' }, message: { message_id: 'm-1', message_type: 'text', chat_id: 'chat-1', content: JSON.stringify({ text: 'hello', unknown: true }) } } };
    const feishuMessage = await api('POST', feishu.url, feishuPayload);
    const feishuDetail = await api('GET', `/api/messages/${feishuMessage.messageId}`, undefined, token);
    assert.equal(feishuDetail.metadata.version, '2.0');
    assert.equal(JSON.parse(feishuDetail.platformData.event.payload.event.message.content).text, 'hello');
    assert.equal(JSON.parse(feishuDetail.platformData.event.payload.event.message.content).unknown, true);
    assert.equal(feishuDetail.platformData.event.payload.event.sender.sender_id.open_id, 'user-open-id');
    // Both credentials must remain independent through D1 storage/decryption.
    const encryptedFeishu = await api('POST', '/api/webhook/configs', { name: 'Encrypted Feishu', platform: { provider: 'feishu', credentials: { verificationToken: 'verification-token', encryptKey: 'different-encryption-key' } } }, token);
    const iv = Buffer.alloc(16, 7);
    const cipher = createCipheriv('aes-256-cbc', createHash('sha256').update('different-encryption-key').digest(), iv);
    const ciphertext = Buffer.concat([iv, cipher.update(JSON.stringify({ type: 'url_verification', token: 'verification-token', challenge: 'test-challenge' })), cipher.final()]);
    const challenge = await fetch(origin + encryptedFeishu.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ encrypt: ciphertext.toString('base64') }) });
    assert.equal(challenge.status, 200);
    assert.deepEqual(await challenge.json(), { challenge: 'test-challenge' });
    assert.equal(encryptedFeishu.platform.authentication, 'feishuEncrypted');
    const decodedMessage = { schema: '2.0', header: { event_id: 'encrypted-message-1', event_type: 'im.message.receive_v1', app_id: 'app-1' }, event: { message: { message_id: 'encrypted-m1', message_type: 'text', content: JSON.stringify({ text: 'decoded original' }), parent_id: null } }, opaque: { retained: true } };
    const messageCipher = createCipheriv('aes-256-cbc', createHash('sha256').update('different-encryption-key').digest(), iv);
    const encryptedBody = JSON.stringify({ encrypt: Buffer.concat([iv, messageCipher.update(JSON.stringify(decodedMessage)), messageCipher.final()]).toString('base64') });
    const encryptedTime = Math.floor(Date.now() / 1000).toString();
    const nonce = 'stored-plaintext-test';
    const messageSignature = createHash('sha256').update(encryptedTime).update(nonce).update('different-encryption-key').update(encryptedBody).digest('hex');
    const acceptedEncrypted = await fetch(origin + encryptedFeishu.url, { method: 'POST', body: encryptedBody, headers: { 'Content-Type': 'application/json', 'X-Lark-Request-Timestamp': encryptedTime, 'X-Lark-Request-Nonce': nonce, 'X-Lark-Signature': messageSignature } });
    const encryptedAck = await acceptedEncrypted.json();
    assert.equal(acceptedEncrypted.status, 200, JSON.stringify(encryptedAck));
    const encryptedPath = `/api/messages/${encryptedAck.data.messageId}`;
    const encryptedDetail = await api('GET', encryptedPath, undefined, token);
    const storedEncrypted = localSql(`SELECT raw_headers,raw_payload,content_type FROM notify_messages WHERE id='${encryptedAck.data.messageId}';`)[0];
    assert.equal(storedEncrypted.content_type, 'application/json');
    assert.deepEqual(JSON.parse(storedEncrypted.raw_payload), decodedMessage);
    assert.ok(Array.isArray(JSON.parse(storedEncrypted.raw_headers)));
    const encryptedRaw = await inspectRaw(encryptedPath);
    assert.deepEqual(JSON.parse(encryptedRaw.payload), decodedMessage);
    assert.equal(encryptedRaw.payload, storedEncrypted.raw_payload);
    assert.equal(encryptedRaw.contentType, storedEncrypted.content_type);
    await api('PATCH', `/api/webhook/configs/${encryptedFeishu.id}`, { platform: { provider: 'feishu', credentials: { verificationToken: 'rotated-token', encryptKey: 'rotated-key' } } }, token);
    assert.deepEqual((await api('GET', encryptedPath, undefined, token)).platformData, encryptedDetail.platformData);
    assert.equal((await api('PATCH', encryptedPath, { pinned: true }, token)).pinned, true);
    const githubFixtures = JSON.parse(await readFile(new URL('../../nomail-core/src/webhook/platforms/github/fixtures/deliveries.json', import.meta.url), 'utf8'));
    const detailedGithub = await api('POST', '/api/webhook/configs', { name: 'Detailed GitHub', platform: { provider: 'github', credentials: { secret: 'github-example-secret' } } }, token);
    for (const fixture of githubFixtures) {
      const body = JSON.stringify(fixture.payload);
      const form = new URLSearchParams({ payload: body }).toString();
      let messageId;
      for (const [wire, contentType, duplicate] of [[body, 'application/json', false], [form, 'application/x-www-form-urlencoded', true]]) {
        const signature = createHmac('sha256', 'github-example-secret').update(wire).digest('hex');
        const response = await fetch(origin + detailedGithub.url, { method: 'POST', body: wire, headers: {
          'Content-Type': contentType, 'X-GitHub-Event': fixture.event, 'X-GitHub-Delivery': fixture.name, 'X-Hub-Signature-256': `sha256=${signature}`,
        } });
        const ack = await response.json();
        assert.equal(response.status, 200, JSON.stringify(ack));
        validateResponse('POST', detailedGithub.url, 200, ack);
        assert.equal(ack.data.duplicate, duplicate);
        if (duplicate) assert.equal(ack.data.messageId, messageId);
        messageId = ack.data.messageId;
      }
      const path = `/api/messages/${messageId}`;
      const detail = await api('GET', path, undefined, token);
      const expected = structuredClone(fixture.payload);
      delete expected.future_metadata;
      assert.deepEqual(detail.platformData.event.payload, expected, fixture.name);
      assert.equal(detail.platformDataError, null);
      assert.equal(detail.metadata.deduplicationKey.scope, 'github:delivery');
      const updated = await api('PATCH', path, { pinned: true, status: 'read' }, token);
      assert.deepEqual(updated.platformData, detail.platformData);
      const raw = await inspectRaw(path);
      assert.deepEqual(JSON.parse(raw.payload), fixture.payload);
      assert.ok(raw.header.every(h => h.name.toLowerCase() !== 'x-hub-signature-256'));
    }
    for (const platform of [
      { provider: 'uptimekuma', credentials: {} },
      { provider: 'gitlab', credentials: { type: 'signingToken', signingToken: 'whsec_cGxhdGZvcm0tc2VjcmV0' } },
      { provider: 'mailflare', credentials: { secret: 'platform-secret' } },
      { provider: 'gitea', credentials: { secret: 'platform-secret' } },
      { provider: 'appstoreconnect', credentials: { secret: 'platform-secret' } },
      { provider: 'gitlab', credentials: { type: 'secretToken', secretToken: 'platform-secret' } },
      { provider: 'stripe', credentials: { signingSecrets: ['whsec_retired', 'whsec_platform-secret'] } },
      { provider: 'slack', credentials: { signingSecret: 'platform-secret' } },
      { provider: 'telegram', credentials: { secretToken: 'platform-secret' } },
      { provider: 'shopify', credentials: { clientSecret: 'platform-secret' } },
    ]) {
      const item = await api('POST', '/api/webhook/configs', { name: 'Platform test', platform }, token);
      const path = `/api/webhook/configs/${item.id}`;
      assert.equal(item.platform.provider, platform.provider);
      assert.equal(item.platform.credentials, undefined);
      assert.ok(!JSON.stringify(item).includes('platform-secret'));
      assert.deepEqual(await api('GET', path, undefined, token), item);
      const payloads = {
        uptimekuma: { heartbeat: { monitorID: 42, status: 0, msg: 'Connection refused', ping: null, important: true }, monitor: { id: 42, name: 'Example API', url: 'https://example.invalid/health' }, msg: '[Example API] [Down] Connection refused' },
        mailflare: { type: 'message.inbound', data: { messageId: 'msg_matrix', from: 'sender@example.com', to: 'inbox@example.com', subject: 'Mailflare test', cc: null } },
        gitea: { action: 'assigned', issue: { number: 1, title: 'Test', is_locked: true, milestone: null, labels: [] }, sender: { id: -2, login: 'actions' } },
        appstoreconnect: { data: { type: 'appStoreVersionAppVersionStateUpdated', id: 'matrix', version: 1, attributes: { oldValue: 'PREPARE_FOR_SUBMISSION', newValue: 'READY_FOR_REVIEW', timestamp: null }, relationships: { instance: { data: { type: 'appStoreVersions', id: 'example-version' } } } }, future: { keep: true } },
        gitlab: { object_kind: 'issue', project: null, commits: [], object_attributes: { title: 'Test', milestone_id: null } },
        stripe: { id: 'evt_matrix', object: 'event', type: 'payment_intent.succeeded', request: null, livemode: false, pending_webhooks: 0, data: { object: { id: 'pi_test' } } },
        slack: { type: 'event_callback', event_id: 'EvMatrix', team_id: null, event: { type: 'message', text: 'Test', user: null } },
        telegram: { update_id: 123, message: { message_id: 1, chat: { id: 1, type: 'private' }, text: 'Test', from: null, entities: [] } },
        shopify: { id: 123, title: 'Test', name: null },
      };
      const raw = JSON.stringify(payloads[platform.provider]);
      const time = Math.floor(Date.now() / 1000).toString();
      const sign = (key, input, encoding = 'hex') => createHmac('sha256', key).update(input).digest(encoding);
      let headers;
      switch (platform.provider) {
        case 'uptimekuma': headers = {}; break;
        case 'mailflare': headers = { 'X-Email-Platform-Event': 'message.inbound', 'X-Email-Platform-Delivery': 'whd_matrix', 'X-Email-Platform-Attempt': '1', 'X-Email-Platform-Signature': sign('platform-secret', raw) }; break;
        case 'gitea': headers = { 'X-Gitea-Event': 'issues', 'X-Gitea-Event-Type': 'issue_assign', 'X-Gitea-Delivery': 'matrix', 'X-Gitea-Signature': sign('platform-secret', raw) }; break;
        case 'appstoreconnect': headers = { 'X-Apple-Signature': 'hmacsha256=' + sign('platform-secret', raw) }; break;
        case 'gitlab':
          headers = platform.credentials.type === 'signingToken'
            ? { 'X-Gitlab-Event': 'Issue Hook', 'webhook-id': 'matrix', 'webhook-timestamp': time, 'webhook-signature': 'v1,' + sign('platform-secret', `matrix.${time}.${raw}`, 'base64') }
            : { 'X-Gitlab-Event': 'Issue Hook', 'X-Gitlab-Token': 'platform-secret' };
          break;
        case 'stripe': headers = { 'Stripe-Signature': `t=${time},v1=${sign('whsec_platform-secret', `${time}.${raw}`)}` }; break;
        case 'slack': headers = { 'X-Slack-Request-Timestamp': time, 'X-Slack-Signature': 'v0=' + sign('platform-secret', `v0:${time}:${raw}`) }; break;
        case 'telegram': headers = { 'X-Telegram-Bot-Api-Secret-Token': 'platform-secret' }; break;
        case 'shopify': headers = { 'X-Shopify-Topic': 'products/create', 'X-Shopify-Shop-Domain': 'test.myshopify.com', 'X-Shopify-API-Version': '2026-10', 'X-Shopify-Hmac-Sha256': sign('platform-secret', raw, 'base64') }; break;
      }
      headers = { ...headers, Authorization: 'Bearer raw-private-credential', Cookie: 'session=raw-private-credential', 'X-Api-Key': 'raw-private-credential', 'X-Raw-Unknown': 'retained', 'X-Raw-Empty': '', 'X-Raw-Repeated': 'one, two' };
      const response = await fetch(origin + item.url, { method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', ...headers } });
      const ack = await response.json();
      assert.equal(response.status, 200, JSON.stringify(ack));
      validateResponse('POST', item.url, 200, ack);
      const detail = await api('GET', `/api/messages/${ack.data.messageId}`, undefined, token);
      assert.equal(detail.provider, platform.provider);
      assert.deepEqual(Object.keys(detail.platformData.event).sort(), ['header', 'payload']);
      assert.equal(typeof detail.platformData.event.header, 'object');
      assert.ok(!JSON.stringify(detail.platformData.event).includes('platform-secret'));
      const expectedPayload = structuredClone(payloads[platform.provider]);
      if (platform.provider === 'appstoreconnect') delete expectedPayload.future;
      assert.deepEqual(detail.platformData.event.payload, expectedPayload);
      const captured = await inspectRaw(`/api/messages/${ack.data.messageId}`);
      if (platform.provider === 'uptimekuma') {
        assert.equal(item.platform.authentication, 'none');
        assert.equal(detail.metadata.eventType, 'down');
        assert.equal(detail.metadata.deduplicationKey, null);
        const fixtures = JSON.parse(await readFile(new URL('../../nomail-core/src/webhook/platforms/uptime_kuma/fixtures/notifications.json', import.meta.url), 'utf8'));
        for (const fixture of fixtures) {
          const ids = [];
          for (let i = 0; i < 2; i++) {
            const response = await fetch(origin + item.url, {
              method: 'POST', body: JSON.stringify(fixture.payload),
              headers: { 'Content-Type': 'application/json' },
            });
            const received = await response.json();
            assert.equal(response.status, 200, fixture.name);
            validateResponse('POST', item.url, 200, received);
            assert.equal(received.data.duplicate, false);
            ids.push(received.data.messageId);
          }
          assert.notEqual(ids[0], ids[1]);
          const path = `/api/messages/${ids[0]}`;
          const sample = await api('GET', path, undefined, token);
          assert.deepEqual(sample.platformData.event.payload, fixture.payload);
          assert.equal(sample.metadata.eventType, fixture.name);
          assert.equal(sample.platformDataError, null);
          const original = await inspectRaw(path);
          assert.deepEqual(JSON.parse(original.payload), fixture.payload);
          assert.ok(!JSON.stringify(original.header).includes('platform-secret'));
        }
      }
      if (platform.provider === 'mailflare') {
        assert.ok(captured.header.every(h => h.name.toLowerCase() !== 'x-email-platform-signature'));
        assert.equal(detail.metadata.deduplicationKey.scope, 'mailflare:delivery');
        const retry = await fetch(origin + item.url, { method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', ...headers, 'X-Email-Platform-Attempt': '2' } });
        const retried = await retry.json();
        assert.equal(retry.status, 200);
        assert.equal(retried.data.duplicate, true);
        assert.equal(retried.data.messageId, ack.data.messageId);
        const fixtures = JSON.parse(await readFile(new URL('../../nomail-core/src/webhook/platforms/mailflare/fixtures/database_samples.json', import.meta.url), 'utf8'));
        for (const fixture of fixtures) {
          const body = JSON.stringify(fixture.payload);
          const signature = sign('platform-secret', body);
          let messageId;
          for (const duplicate of [false, true]) {
            const response = await fetch(origin + item.url, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...fixture.headers, 'x-email-platform-attempt': duplicate ? '2' : '1', 'X-Email-Platform-Signature': signature } });
            const acknowledgement = await response.json();
            assert.equal(response.status, 200, fixture.name);
            validateResponse('POST', item.url, 200, acknowledgement);
            assert.equal(acknowledgement.data.duplicate, duplicate);
            if (duplicate) assert.equal(acknowledgement.data.messageId, messageId);
            messageId = acknowledgement.data.messageId;
          }
          const samplePath = `/api/messages/${messageId}`;
          const sample = await api('GET', samplePath, undefined, token);
          assert.deepEqual(sample.platformData.event.payload, fixture.payload, fixture.name);
          assert.equal(sample.title, fixture.payload.data.subject);
          assert.equal(sample.platformDataError, null);
          const original = await inspectRaw(samplePath);
          assert.deepEqual(JSON.parse(original.payload), fixture.payload);
          assert.ok(original.header.every(header => header.name.toLowerCase() !== 'x-email-platform-signature'));
        }
      }
      assert.equal(captured.contentType, 'application/json');
      assert.deepEqual(JSON.parse(captured.payload), payloads[platform.provider]);
      for (const [name, value] of Object.entries(headers)) {
        if (!blockedRawHeaders.has(name.toLowerCase())) {
          assert.ok(captured.header.some(h => h.name.toLowerCase() === name.toLowerCase() && h.value === value), `missing raw header ${name}`);
        }
      }
      if (platform.provider === 'stripe') {
        const fixtures = JSON.parse(await readFile(new URL('../../nomail-core/src/webhook/platforms/stripe/fixtures/deliveries.json', import.meta.url), 'utf8'));
        for (const fixture of fixtures) {
          const body = JSON.stringify(fixture.body);
          const timestamp = Math.floor(Date.now() / 1000).toString();
          const signature = `t=${timestamp},v1=${sign('whsec_platform-secret', `${timestamp}.${body}`)}`;
          let messageId;
          for (const duplicate of [false, true]) {
            const response = await fetch(origin + item.url, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signature } });
            const ack = await response.json();
            assert.equal(response.status, 200, JSON.stringify(ack));
            validateResponse('POST', item.url, 200, ack);
            assert.equal(ack.data.duplicate, duplicate);
            if (duplicate) assert.equal(ack.data.messageId, messageId);
            messageId = ack.data.messageId;
          }
          const messagePath = `/api/messages/${messageId}`;
          const detail = await api('GET', messagePath, undefined, token);
          assert.deepEqual(detail.platformData?.event.payload ?? null, fixture.projection, fixture.name);
          assert.equal(detail.platformDataError === null, fixture.projection !== null);
          assert.equal(detail.metadata.deduplicationKey.scope, 'stripe:event');
          const updated = await api('PATCH', messagePath, { pinned: true, status: 'read' }, token);
          assert.deepEqual(updated.platformData, detail.platformData);
          const raw = await inspectRaw(messagePath);
          assert.deepEqual(JSON.parse(raw.payload), fixture.body);
          assert.ok(raw.header.every(h => h.name.toLowerCase() !== 'stripe-signature'));
        }
      }
      if (['telegram', 'appstoreconnect'].includes(platform.provider)) {
        const unmodeled = { future_envelope: { keep: true }, update_id: null };
        const body = JSON.stringify(unmodeled);
        const intakeHeaders = platform.provider === 'telegram'
          ? { 'X-Telegram-Bot-Api-Secret-Token': 'platform-secret' }
          : { 'X-Apple-Signature': 'hmacsha256=' + sign('platform-secret', body) };
        let previousId;
        for (let i = 0; i < 2; i++) {
          const response = await fetch(origin + item.url, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...intakeHeaders } });
          const ack = await response.json();
          assert.equal(response.status, 200, JSON.stringify(ack));
          validateResponse('POST', item.url, 200, ack);
          assert.equal(ack.data.duplicate, false);
          assert.notEqual(ack.data.messageId, previousId);
          previousId = ack.data.messageId;
          const path = `/api/messages/${ack.data.messageId}`;
          const detail = await api('GET', path, undefined, token);
          assert.equal(detail.platformData, null);
          assert.equal(typeof detail.platformDataError, 'string');
          assert.equal(detail.metadata.deduplicationKey, null);
          assert.deepEqual(JSON.parse((await inspectRaw(path)).payload), unmodeled);
          const updated = await api('PATCH', path, { pinned: true, status: 'read' }, token);
          assert.equal(updated.pinned, true);
          assert.equal(updated.status, 'read');
          assert.equal(updated.platformData, null);
          await api('DELETE', path, undefined, token);
        }
      }
      if (platform.provider === 'slack') {
        for (const fields of [
          {},
          { command: '/example', team_id: 'T1', user_id: 'U1', text: ' text\n 中文 ' },
          { payload: JSON.stringify({ type: 'block_actions', team: { id: 'T1' }, actions: [{ action_id: 'approve', value: null }] }) },
        ]) {
          const body = new URLSearchParams(fields).toString();
          const response = await fetch(origin + item.url, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Slack-Request-Timestamp': time, 'X-Slack-Signature': 'v0=' + sign('platform-secret', `v0:${time}:${body}`), 'X-Raw-Unknown': 'form-transport' } });
          const received = await response.json();
          assert.equal(response.status, 200, JSON.stringify(received));
          const original = await inspectRaw(`/api/messages/${received.data.messageId}`);
          assert.equal((await api('GET', `/api/messages/${received.data.messageId}`, undefined, token)).hasRawPayload, true);
          const storedForm = localSql(`SELECT raw_payload,content_type FROM notify_messages WHERE id='${received.data.messageId}';`)[0];
          assert.equal(original.payload, storedForm.raw_payload);
          assert.equal(original.contentType, storedForm.content_type);
          assert.ok(original.header.some(h => h.name.toLowerCase() === 'x-raw-unknown' && h.value === 'form-transport'));
          assert.ok(original.header.some(h => h.name.toLowerCase() === 'content-type' && h.value === 'application/x-www-form-urlencoded'));
          if (fields.payload) {
            assert.equal(storedForm.content_type, 'application/json');
            assert.deepEqual(JSON.parse(storedForm.raw_payload), JSON.parse(fields.payload));
            assert.equal(original.contentType, 'application/json');
            assert.deepEqual(JSON.parse(original.payload), JSON.parse(fields.payload));
          } else {
            assert.equal(storedForm.content_type, 'application/x-www-form-urlencoded');
            assert.deepEqual(Object.fromEntries(new URLSearchParams(storedForm.raw_payload)), fields);
            assert.equal(original.contentType, 'application/x-www-form-urlencoded');
            assert.deepEqual(Object.fromEntries(new URLSearchParams(original.payload)), fields);
          }
        }
      }
      if (platform.provider === 'telegram') {
        const fixtures = JSON.parse(await readFile(new URL('../../nomail-core/src/webhook/platforms/telegram/fixtures/updates.json', import.meta.url), 'utf8'));
        for (const fixture of fixtures) {
          const payload = { ...fixture, future_metadata: { retained: true } };
          const response = await fetch(origin + item.url, { method: 'POST', body: JSON.stringify(payload), headers: { 'Content-Type': 'application/json', ...headers } });
          const ack = await response.json();
          assert.equal(response.status, 200, JSON.stringify(ack));
          validateResponse('POST', item.url, 200, ack);
          assert.equal(ack.data.duplicate, false);
          const path = `/api/messages/${ack.data.messageId}`;
          const detail = await api('GET', path, undefined, token);
          assert.deepEqual(detail.platformData.event.payload, fixture);
          assert.equal(detail.metadata.deduplicationKey.scope, 'telegram:bot-update');
          const original = await inspectRaw(path);
          assert.deepEqual(JSON.parse(original.payload), payload);
          const replay = await fetch(origin + item.url, { method: 'POST', body: JSON.stringify(fixture), headers: { 'Content-Type': 'application/json', ...headers } });
          const duplicate = await replay.json();
          assert.equal(replay.status, 200, JSON.stringify(duplicate));
          validateResponse('POST', item.url, 200, duplicate);
          assert.equal(duplicate.data.duplicate, true);
          assert.equal(duplicate.data.messageId, ack.data.messageId);
        }
      }
      if (platform.provider === 'gitea') {
        const probes = JSON.parse(await readFile(new URL('../../nomail-core/src/webhook/platforms/gitea/fixtures/wire-probes.json', import.meta.url), 'utf8'));
        for (const probe of probes) {
          const delivery = `gitea-source-${probe.payload_type}-${probe.mode}`;
          const event = probe.events[0];
          const body = JSON.stringify(probe.payload);
          const signature = sign('platform-secret', body);
          let messageId;
          for (const duplicate of [false, true]) {
            const wire = duplicate ? new URLSearchParams({ payload: body }).toString() : body;
            const response = await fetch(origin + item.url, { method: 'POST', body: wire, headers: {
              'Content-Type': duplicate ? 'application/x-www-form-urlencoded' : 'application/json',
              'X-Gitea-Event': event.event, 'X-Gitea-Event-Type': event.event_type,
              'X-Gitea-Delivery': delivery, 'X-Gitea-Signature': signature,
            } });
            const ack = await response.json();
            assert.equal(response.status, 200, JSON.stringify(ack));
            validateResponse('POST', item.url, 200, ack);
            assert.equal(ack.data.duplicate, duplicate);
            if (duplicate) assert.equal(ack.data.messageId, messageId);
            messageId = ack.data.messageId;
          }
          const messagePath = `/api/messages/${messageId}`;
          const detail = await api('GET', messagePath, undefined, token);
          assert.deepEqual(detail.platformData.event.payload, probe.payload, delivery);
          assert.equal(detail.platformData.event.header.event_type, event.event_type);
          const updated = await api('PATCH', messagePath, { pinned: true, status: 'read' }, token);
          assert.deepEqual(updated.platformData, detail.platformData);
          assert.deepEqual(JSON.parse((await inspectRaw(messagePath)).payload), probe.payload);
        }
        const detail = await api('GET', `/api/messages/${ack.data.messageId}`, undefined, token);
        assert.equal(detail.platformData.provider, 'gitea');
        assert.equal(detail.platformData.event.payload.sender.id, -2);
        assert.equal(detail.platformData.event.payload.issue.is_locked, true);
        assert.equal(detail.platformData.event.header.event_type, 'issue_assign');
        assert.equal(detail.metadata.deduplicationKey.scope, 'gitea:delivery');
        for (const [delivery, duplicate] of [['matrix', true], ['matrix-replay', false]]) {
          const response = await fetch(origin + item.url, { method: 'POST', body: new URLSearchParams({ payload: raw }).toString(), headers: { ...headers, 'X-Gitea-Delivery': delivery, 'Content-Type': 'application/x-www-form-urlencoded' } });
          const replay = await response.json();
          assert.equal(response.status, 200, JSON.stringify(replay));
          validateResponse('POST', item.url, 200, replay);
          assert.equal(replay.data.duplicate, duplicate);
          assert.equal(replay.data.messageId === ack.data.messageId, duplicate);
        }
        const original = await inspectRaw(`/api/messages/${ack.data.messageId}`);
        assert.deepEqual(JSON.parse(original.payload), payloads.gitea);
      }
      await api('POST', item.url, { title: 'unauthenticated' }, undefined, platform.provider === 'uptimekuma' ? 200 : 401);
      if (platform.provider === 'appstoreconnect') {
        const detail = await api('GET', `/api/messages/${ack.data.messageId}`, undefined, token);
        assert.equal(detail.platformData.provider, 'appstoreconnect');
        assert.equal(detail.platformData.event.payload.data.type, 'appStoreVersionAppVersionStateUpdated');
        assert.equal(detail.platformData.event.payload.data.attributes.oldValue, 'PREPARE_FOR_SUBMISSION');
        assert.equal(detail.platformData.event.payload.data.attributes.newValue, 'READY_FOR_REVIEW');
        assert.equal(detail.platformData.event.payload.data.relationships.instance.data.id, 'example-version');
        assert.equal(detail.metadata.version, '1');
        assert.equal(detail.metadata.deduplicationKey.scope, 'appstoreconnect:event');
        const next = structuredClone(payloads.appstoreconnect);
        next.data.id = 'matrix-next-event';
        for (const [body, duplicate] of [[raw, true], [JSON.stringify(next), false]]) {
          const response = await fetch(origin + item.url, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Apple-Signature': 'hmacsha256=' + sign('platform-secret', body) } });
          const replay = await response.json();
          assert.equal(response.status, 200, JSON.stringify(replay));
          validateResponse('POST', item.url, 200, replay);
          assert.equal(replay.data.duplicate, duplicate);
          assert.equal(replay.data.messageId === ack.data.messageId, duplicate);
        }
        const original = await inspectRaw(`/api/messages/${ack.data.messageId}`);
        assert.deepEqual(JSON.parse(original.payload), payloads.appstoreconnect);
      }
      await api('PATCH', path, { platform: { provider: 'github' } }, token, 400);
      assert.deepEqual(await api('GET', path, undefined, token), item);
      const switched = await api('PATCH', path, { platform: anonymousGeneric }, token);
      assert.equal(switched.platform.authentication, 'none');
      assert.equal(switched.key, item.key);
      await api('POST', item.url, { title: 'explicit anonymous' });
      await api('DELETE', path, undefined, token);
    }
    for (const item of (await api('GET', '/api/messages', undefined, token)).items) {
      assert.equal(typeof item.level, 'string');
      assert.equal(Object.hasOwn(item, 'platformData'), false);
      assert.equal(Object.hasOwn(item, 'raw_payload'), false);
    }
    const refreshes = await Promise.all(Array.from({ length: 2 }, () => fetch(origin + '/api/auth/refresh-token', { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'nomail-refresh-agent' }, body: JSON.stringify({ refreshToken: login.refreshToken }) })));
    assert.deepEqual(refreshes.map(r => r.status).sort(), [200, 401]);
    const refreshed = (await refreshes.find(r => r.status === 200).json()).data;
    assert.deepEqual(refreshed.user, login.user);
    token = refreshed.accessToken;
    // Deployment-specific capacity errors still obey the public Core error
    // envelope, rather than leaking a private DO's plain-text response.
    const subscriptions = [];
    let limited = false;
    try {
      for (let i = 0; i < 34; i++) {
        const response = await fetch(origin + '/api/messages/stream', { headers: { Authorization: `Bearer ${token}` } });
        if (response.status === 429) {
          validateResponse('GET', '/api/messages/stream', 429, await response.json());
          limited = true;
          break;
        }
        assert.equal(response.status, 200);
        subscriptions.push(response);
      }
      assert.equal(limited, true);
    } finally {
      await Promise.all(subscriptions.map(response => response.body.cancel()));
    }
    const devices = await api('GET', '/api/device', undefined, token);
    assert.equal(Object.hasOwn(devices[0], 'pushEnabled'), false);
    assert.equal(devices.find(device => device.deviceId === 'a').userAgent, 'nomail-refresh-agent');
    const rejectedRefresh = await fetch(origin + '/api/auth/refresh-token', { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'must-not-update-device' }, body: JSON.stringify({ refreshToken: login.refreshToken }) });
    assert.equal(rejectedRefresh.status, 401);
    assert.equal((await api('GET', '/api/device', undefined, token)).find(device => device.deviceId === 'a').userAgent, 'nomail-refresh-agent');
    // D1 batch transactions serialize device-limit decisions across requests.
    const extraLogins = await Promise.all(['b', 'c', 'd', 'e'].map(id => api('POST', '/api/auth/login', loginBody(id))));
    const newest = await api('POST', '/api/auth/login', loginBody('last'));
    token = newest.accessToken;
    const activeDevices = await api('GET', '/api/device', undefined, token);
    assert.equal(activeDevices.filter(device => device.loggedIn).length, 3);
    const accessStatuses = await Promise.all(extraLogins.map(login => fetch(origin + '/api/auth/account', { headers: { Authorization: `Bearer ${login.accessToken}` } }).then(r => r.status)));
    assert.equal(accessStatuses.filter(status => status === 200).length, 2);
    await api('DELETE', '/api/device/b', undefined, token);
    assert.ok(!(await api('GET', '/api/device', undefined, token)).some(device => device.deviceId === 'b'));
    await api('GET', '/api/auth/devices', undefined, token, 404);
    assert.deepEqual(await api('GET', pushPreferences, undefined, token), { enabled: false });
    await api('PUT', pushPreferences, preferences, token);
    await api('PUT', registration, { channel: 'fcm', deviceToken: 'MutedDeviceToken' }, token);
    const muted = await receive({ id: 'muted-event', title: 'Muted', level: 'low' });
    assert.equal((await api('GET', `/api/messages/${muted.messageId}`, undefined, token)).level, 'low');
    assert.deepEqual(localSql(`SELECT delivery_id FROM push_jobs WHERE message_id='${muted.messageId}';`), []);
    await api('DELETE', registration, undefined, token);
    await api('POST', '/api/push/devices', {}, token, 404);
    await api('PATCH', '/api/push/devices/a', {}, token, 404);
    await api('DELETE', '/api/push/devices/a', undefined, token, 404);
    assert.deepEqual(await api('PATCH', '/api/auth/account', { currentPassword: 'password123', newPassword: 'newpassword123' }, token), login.user);
    await api('GET', '/api/messages', undefined, token, 401);
    const again = await api('POST', '/api/auth/login', { ...loginBody('a'), password: 'newpassword123' });
    token = again.accessToken;
    await api('DELETE', '/api/device/a/session', undefined, token);
    await api('GET', '/api/messages', undefined, token, 401);
    // The scope-isolation fixture also creates an account: hide ALL accounts so
    // this verifies that soft deletion alone never reopens setup.
    localSql("UPDATE users SET deleted_at='2026-01-01';");
    const deletedAccounts = localSql('SELECT * FROM users ORDER BY id;');
    assert.deepEqual(await api('GET', '/api/auth/setup'), { initialized: true });
    await api('POST', '/api/auth/setup', { username: 'replacement', password: 'password456' }, undefined, 409);
    assert.deepEqual(localSql('SELECT * FROM users ORDER BY id;'), deletedAccounts);
  } finally {
    if (worker) await worker.dispose();
    await rm(state, { recursive: true, force: true });
  }
});
