const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const {createHash} = require('node:crypto');

const source = fs.readFileSync(path.resolve(__dirname, '../extensions/chatgpt-image/worker.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../extensions/chatgpt-image/manifest.json'), 'utf8'));

test('0.1.52 manifest grants only the host access needed for local bridge and ChatGPT reinjection', () => {
  assert.equal(manifest.version, '0.1.52');
  assert.ok(manifest.permissions.includes('scripting'));
  assert.deepEqual(manifest.host_permissions, ['http://127.0.0.1:18767/*', 'https://chatgpt.com/*']);
  for (const permission of ['tabs', 'cookies', 'webRequest', 'debugger'])
    assert.equal(manifest.permissions.includes(permission), false);
  assert.doesNotMatch(source, /targetAddressSpace/);
});

function harness({tabUrl = 'https://chatgpt.com/', tabUrlRedacted = false, tabExists = true, active = null, state = {state: 'claimed', expected_model: 'Create image'}, next = {}, inspection = {fresh: true, model: 'Create image', input_protocol: 2, idle: true}, preparation = {fresh: true, model: 'Create image', input_protocol: 2, idle: true}, inspectError = '', prepareError = '', deleteResponse = {deleted: true}, deleteError = '', removeError = '', holdDeleteConfirmation = false, autoDeleteConfirmation = false, responses = {}, failPaths = [], storage: sharedStorage = null, failures = 0, requestError = null, httpError = 0, httpErrorBody = {}, holdPath = '', holdTabLookup = false, scriptingAvailable = false, scriptingError = '', inspectionAfterInjection = null, inspectErrorAfterInjection = '', candidateTabs = [], identities = {}, identityErrors = {}, identityErrorsAfterInjection = {}, queryError = '', allowCreate = false, createError = '', settleCleanupRoute = false, cleanupOwnerAction = false, allowUpdate = false, windowId = undefined, activeTabs = []} = {}) {
  let listener;
  let alarmListener;
  const storage = sharedStorage || {};
  if (active) storage.active = active;
  const requests = [];
  const alarms = [];
  const tabLookups = [];
  const tabMessages = [];
  const scriptInjections = [];
  let releaseNetwork;
  const networkGate = new Promise(resolve => { releaseNetwork = resolve; });
  let releaseTabLookup;
  const tabGate = new Promise(resolve => { releaseTabLookup = resolve; });
  let releaseDeleteConfirmation;
  const deleteGate = new Promise(resolve => { releaseDeleteConfirmation = resolve; });
  let activeInspection = inspection;
  let activeInspectError = inspectError;
  let reloadCalls = 0;
  let replacedListener;
  const createdTabs = [];
  const tabUpdates = [];
  const windowUpdates = [];
  const removedTabs = [];
  const cleanupInspectionPaths = [];
  let cleanupRouteSettled = false;
  const scripting = scriptingAvailable ? {async executeScript(details) {
    scriptInjections.push(details);
    if (scriptingError) throw new Error(scriptingError);
    identityErrors[details.target.tabId] = identityErrorsAfterInjection[details.target.tabId] || '';
    activeInspection = inspectionAfterInjection || activeInspection;
    activeInspectError = inspectErrorAfterInjection;
  }} : undefined;
  const chrome = {
    storage: {local: {
      async get(keys) { const out = {}; for (const key of Array.isArray(keys) ? keys : [keys]) out[key] = storage[key]; return out; },
      async set(values) { Object.assign(storage, values); },
      async remove(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) delete storage[key]; }
    }},
    runtime: {onMessage: {addListener(fn) { listener = fn; }}, getManifest() { return {version: manifest.version}; },
      getURL(path = '') { return `chrome-extension://unit-test/${path}`; }, reload() { reloadCalls++; }},
    alarms: {onAlarm: {addListener(fn) { alarmListener = fn; }}, async create(...args) { alarms.push(args); }, async clear(...args) { alarms.push(['clear', ...args]); }},
    tabs: {
      onReplaced: {addListener(fn) { replacedListener = fn; }},
      async query({url, active: onlyActive} = {}) {
        if (queryError) throw new Error(queryError);
        if (onlyActive === true) return activeTabs;
        if (typeof url !== 'string') return candidateTabs;
        const prefix = url.endsWith('*') ? url.slice(0, -1) : '';
        return candidateTabs.filter(tab => prefix ? (tab.url || '').startsWith(prefix) : tab.url === url);
      },
      ...(allowUpdate ? {async update(id, props) { tabUpdates.push({id, ...props}); return {id, windowId}; }} : {}),
      ...(allowCreate ? {async create(props) {
        createdTabs.push(props);
        if (createError) throw new Error(createError);
        const timeoutTab = /^https:\/\/chatgpt\.com\/c\/[a-f0-9-]{36}$/.test(props.url || "");
        const tab = {id: 42, url: settleCleanupRoute ? "https://chatgpt.com/" : props.url,
          _timeoutCleanup: timeoutTab, _targetUrl: settleCleanupRoute ? props.url : "", _routeReads: 0, status: "complete"};
        candidateTabs.push(tab);
        return tab;
      }} : {}),
      async get(id) {
        tabLookups.push(id);
        if (holdTabLookup) await tabGate;
        const candidate = candidateTabs.find(tab => tab.id === id);
        if (candidate) {
          if (candidate._targetUrl && candidate.url !== candidate._targetUrl && ++candidate._routeReads >= 4) {
            candidate.url = candidate._targetUrl;
            cleanupRouteSettled = true;
          }
          return {...candidate};
        }
        if (!tabExists) return null;
        return {id, ...(windowId === undefined ? {} : {windowId}), ...(tabUrlRedacted ? {} : {url: tabUrl})};
      },
      async remove(id) {
        if (removeError) throw new Error(removeError);
        removedTabs.push(id);
        const index = candidateTabs.findIndex(tab => tab.id === id);
        if (index >= 0) candidateTabs.splice(index, 1);
      },
      async sendMessage(id, message) {
        tabMessages.push({id, message});
        if (message.type === 'image-identity') {
          if (identityErrors[id]) throw new Error(identityErrors[id]);
          return {client_id: identities[id] || ''};
        }
        if (message.type === 'image-bind') return {ok: true};
        if (message.type === 'image-inspect') {
          if (candidateTabs.find(tab => tab.id === id)?._timeoutCleanup) {
            const candidate = candidateTabs.find(tab => tab.id === id);
            const livePath = new URL(candidate?.url || 'about:blank').pathname;
            const chatPath = /^\/c\/[a-f0-9-]{36}$/.test(livePath) ? livePath : '';
            cleanupInspectionPaths.push(chatPath);
            return cleanupOwnerAction
              ? {error: 'Owner action required: complete verification in ChatGPT.', input_protocol: 4,
                result_dom: resultDom({chat_path: chatPath})}
              : {error: 'Existing conversation preserved; inspect its job result instead of submitting again',
                input_protocol: 4, result_dom: resultDom({chat_path: chatPath})};
          }
          if (activeInspectError) throw new Error(activeInspectError);
          return activeInspection;
        }
        if (message.type === 'image-prepare') {
          if (prepareError) throw new Error(prepareError);
          return preparation;
        }
        if (message.type === 'image-delete-timeout') {
          if (deleteError) throw new Error(deleteError);
          return deleteResponse;
        }
        if (message.type === 'image-delete') {
          if (deleteError) throw new Error(deleteError);
          if (['Chat changed after generation; nothing was deleted', 'Native Delete control unavailable. Nothing was submitted.']
            .includes(deleteResponse?.error)) return deleteResponse;
          const reply = await new Promise(resolve => listener({type: 'image-delete-prompt', jobId: message.jobId},
            {tab: {id}, url: `https://chatgpt.com${message.chatPath}`}, resolve));
          if (!reply?.ok) throw new Error(reply?.error || 'Deletion confirmation was not recorded');
          if (autoDeleteConfirmation) {
            const approval = await new Promise(resolve => listener({type: 'image-delete-confirmation', jobId: message.jobId},
              {tab: {id}, url: `https://chatgpt.com${message.chatPath}`}, resolve));
            if (approval?.confirmed !== true) throw new Error('Automatic deletion approval was not confirmed');
          }
          if (holdDeleteConfirmation) await deleteGate;
          return deleteResponse;
        }
        return {accepted: true};
      }
    },
    ...(allowUpdate ? {windows: {async update(id, props) { windowUpdates.push({id, ...props}); }}} : {}),
    ...(scripting ? {scripting} : {})
  };
  const context = {chrome, URL, crypto: {randomUUID: () => 'client-id'}, AbortSignal, setTimeout,
    async fetch(url, options) {
      const body = JSON.parse(options.body);
      requests.push({url, body, authorization: options.headers.Authorization});
      if (holdPath && url.endsWith(holdPath)) await networkGate;
      if (requestError) throw requestError;
      if (failPaths.some(path => url.endsWith(path))) throw new Error('offline');
      if (failures > 0) { failures--; throw new Error('offline'); }
      if (httpError) return {ok: false, status: httpError, json: async () => httpErrorBody};
      const route = url.split('/').at(-1);
      const configuredResponse = responses[route];
      const response = route === 'status' ? {transport: 'extension-native-ui', ...(configuredResponse || {})} : route === 'state' ? state : route === 'next' ? next
        : Array.isArray(configuredResponse) ? configuredResponse.shift()
          : configuredResponse || (route === 'cleanup' ? {state: 'complete', cleanup_status: body.cleanup_status} : {});
      return {ok: true, json: async () => response};
    }};
  vm.runInNewContext(source, context, {filename: 'worker.js'});
  return {storage, requests, alarms, tabLookups, tabMessages, scriptInjections, receive: listener,
    setNativePairing(fn) { chrome.runtime.sendNativeMessage = fn; },
    resume() { return context.resume(); },
    openRecoveryTab(config) { return context.openRecoveryTab(config); },
    get reloadCalls() { return reloadCalls; },
    fireAlarm() { alarmListener({name: 'poll'}); },
    releaseNetwork() { releaseNetwork(); },
    releaseTabLookup() { releaseTabLookup(); },
    releaseDeleteConfirmation() { releaseDeleteConfirmation(); },
    replaceTab(added, removed) { return replacedListener(added, removed); }, createdTabs, removedTabs, cleanupInspectionPaths,
    tabUpdates, windowUpdates,
    get cleanupRouteSettled() { return cleanupRouteSettled; }};
}

const pairedImageResult = (overrides = {}) => ({
  message: {type: 'image-result', jobId: 'job-1', imageBase64: 'cG5n', chatPath: '/c/123e4567-e89b-12d3-a456-426614174000', ...overrides},
  sender: {tab: {id: 7}, url: 'https://chatgpt.com/c/123e4567-e89b-12d3-a456-426614174000'}
});

function referenceImage(order, role, bytes = Buffer.from(`image-${order}`)) {
  return {order, role, description: `Image ${order}`, name: `input-${String(order).padStart(3, '0')}.png`, mime: 'image/png',
    bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    dimensions: {width: 2, height: 2}, data_base64: bytes.toString('base64'), path: `/private/image-${order}.png`};
}

const uploadDom = () => ({editor_form: true, file_inputs: 3, form_file_inputs: 2, image_inputs: 2,
  form_image_inputs: 1, multiple_image_inputs: 1, unrestricted_inputs: 0, attachment_cards: 1});

const resultDom = (overrides = {}) => ({assistant_role_nodes: 2, user_headings: 1, assistant_headings: 1,
  assistant_images: 2, conversation_images: 2, assistant_body_found: true, busy: false,
  chat_path: '/c/123e4567-e89b-12d3-a456-426614174000', ...overrides});

const promptDom = (overrides = {}) => ({body_chars: 2712, stripped_chars: 2700, matched_chip_chars: 12,
  label_count: 1, starts_with_label: true, ends_with_label: false,
  labels: [{tag: 'SPAN', parent_tag: 'DIV', inline_pill: true, system_hint: true,
    prompt_link: false, in_button: false, matched_chip: true}], ...overrides});

const imageJob = images => ({job_id: 'job-1', mode: 'edit', prompt: 'Use the supplied sources',
  expected_model: 'Create image', images});

const cleanupOnlyPreflight = images => ({...imageJob(images), preflight_only: true,
  clear_preflight_uploads: true, preflight_cleanup_only: true});

function metadataOnly(job) {
  return {...job, images: job.images.map(({data_base64, path: localPath, ...image}) => image)};
}

async function send(h, message, sender = {}) {
  let response;
  h.receive(message, sender, value => { response = value; });
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  return response;
}

async function waitForRequest(h, route, limit = 40) {
  for (let i = 0; i < limit && !h.requests.some(item => item.url.endsWith('/' + route)); i++)
    await new Promise(resolve => setTimeout(resolve, 15));
}

const pairing = overrides => ({type: 'pair', tabId: 7, url: 'https://chatgpt.com/',
  token: 'x'.repeat(40), account: 'second', confirmedAccount: true, ...overrides});

test('native pairing obtains local authorization without user-entered code', async () => {
  const h = harness();
  const nativeCalls = [];
  h.setNativePairing(async (host, message) => {
    nativeCalls.push({host, message});
    return {token: 'n'.repeat(40)};
  });
  const response = await send(h, pairing({token: ''}));
  assert.equal(response.ok, true, response.error);
  assert.deepEqual(JSON.parse(JSON.stringify(nativeCalls)), [{host: 'org.gpt_bridge.pairing', message: {action: 'pair'}}]);
  assert.equal(h.requests[0].authorization, 'Bearer ' + 'n'.repeat(40));
  assert.equal(h.storage.config.token, 'n'.repeat(40));
});

test('native pairing failure does not send requests or save a config', async () => {
  const h = harness();
  h.setNativePairing(async () => { throw new Error('not installed'); });
  const response = await send(h, pairing({token: ''}));
  assert.match(response.error, /install-native/);
  assert.equal(h.requests.length, 0);
  assert.equal(h.storage.config, undefined);
});

test('startup auto-connects without popup and reuses the owned tab', async () => {
  const h = harness({allowCreate: true, responses: {status: {queue_depth: 0}}});
  h.setNativePairing(async () => ({token: 'n'.repeat(40)}));
  await h.resume();
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.storage.config.tabId, 42);
  assert.equal(h.createdTabs.length, 1);
  assert.equal(h.createdTabs[0].active, false);
  assert.equal(h.requests.some(r => r.url.endsWith('/pair')), true);
  await h.resume();
  assert.equal(h.createdTabs.length, 1);
});

test('auto-connect never replaces active or halted work or a deliberate disconnect', async () => {
  for (const storage of [{active: {jobId: 'original'}}, {autoConnectDisabled: true}, {}]) {
    const h = harness({storage, allowCreate: true, responses: {status: {line_halted: true}}});
    h.setNativePairing(async () => ({token: 'n'.repeat(40)}));
    await h.resume();
    assert.equal(h.createdTabs.length, 0);
    assert.equal(h.storage.config, undefined);
  }
});

test('failed bootstrap reuses its own tab on the next attempt, not another new tab', async () => {
  const h = harness({allowCreate: true, failPaths: ['pair']});
  h.setNativePairing(async () => ({token: 'n'.repeat(40)}));
  await h.resume();
  await h.resume();
  assert.equal(h.createdTabs.length, 1);
});

test('auto-connect does not steal an existing profile or trust a different server', async () => {
  for (const status of [{paired: true}, {queue_depth: 3}, {transport: 'unknown'}]) {
    const h = harness({allowCreate: true, responses: {status}});
    h.setNativePairing(async () => ({token: 'n'.repeat(40)}));
    await h.resume();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.createdTabs.length, 0);
    assert.equal(h.storage.config, undefined);
    assert.equal(h.requests.some(r => r.url.endsWith('/pair')), false);
  }
});

test('401 refreshes native authorization without losing original client, tab, or job', async () => {
  const config = {token: 'old-token', clientId: 'original-client', tabId: 7};
  const active = {jobId: 'original-job', tabId: 7};
  const h = harness({storage: {config, active}, httpError: 401});
  h.setNativePairing(async () => ({token: 'n'.repeat(40)}));
  await h.resume();
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.storage.config.token, 'n'.repeat(40));
  assert.equal(h.storage.config.clientId, 'original-client');
  assert.equal(h.storage.config.tabId, 7);
  assert.equal(h.storage.active.jobId, 'original-job');
  assert.equal(h.requests.some(r => r.url.endsWith('/pair') || r.url.endsWith('/next')), false);
});

for (const [name, overrides, tabUrl] of [
  ['unchecked owner confirmation', {confirmedAccount: false}, 'https://chatgpt.com/'],
  ['spoofed supplied URL', {url: 'https://chatgpt.com/'}, 'https://example.com/']
]) {
  test(`pair refuses ${name} without side effects`, async () => {
    const h = harness({tabUrl});
    const result = await send(h, pairing(overrides));
    assert.ok(result.error);
    assert.equal(h.requests.length, 0);
    assert.equal(h.storage.config, undefined);
    assert.deepEqual(h.alarms, []);
  });
}

test('pair uses the Chrome login without an account selector', async () => {
  const h = harness({preparation: {fresh: true, model: 'Create image', input_protocol: 4, idle: true}});
  const result = await send(h, pairing());
  assert.equal(result.ok, true);
  assert.ok(h.tabLookups.length >= 1 && h.tabLookups.every(id => id === 7));
  assert.deepEqual(h.requests[0].body, {client_id: 'client-id', visible_model: 'Create image', input_protocol: 2, tab_id: 7});
  const prepared = h.tabMessages.filter(call => call.message.type === 'image-prepare');
  assert.equal(prepared.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(prepared[0].message)), {type: 'image-prepare', job: {expected_model: 'Create image'}});
  assert.ok(h.tabMessages.some(call => call.message.type === 'image-inspect'));
  assert.ok(h.tabMessages.some(call => call.message.type === 'image-bind'));
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-job'), false);
  assert.equal(JSON.stringify(h.tabMessages).includes('prompt'), false);
  assert.equal(h.storage.config.account, undefined);
  assert.equal(h.storage.config.tabId, 7);
  assert.ok(h.alarms.some(args => args[0] === 'poll'));
  assert.equal(Object.hasOwn(h.requests[0].body, 'retry_timeout_cleanup'), false);
});

test('extension-page tabs can manage the worker while web content senders cannot', async t => {
  const extensionPage = {tab: {id: 99}, url: 'chrome-extension://unit-test/popup.html'};
  await t.test('pair from the extension popup tab is accepted', async () => {
    const h = harness();
    const result = await send(h, pairing(), extensionPage);
    assert.equal(result.ok, true);
    assert.equal(h.requests[0].url.endsWith('/pair'), true);
    assert.equal(h.storage.config.account, undefined);
  });
  await t.test('ChatGPT content sender is rejected before pairing side effects', async () => {
    const h = harness();
    const result = await send(h, pairing(), {tab: {id: 7}, url: 'https://chatgpt.com/'});
    assert.match(result.error, /Unknown extension message/);
    assert.equal(h.requests.length, 0);
    assert.equal(h.storage.config, undefined);
  });
  await t.test('a different extension origin is not trusted', async () => {
    const h = harness();
    const result = await send(h, pairing(), {tab: {id: 99}, url: 'chrome-extension://other-extension/popup.html'});
    assert.match(result.error, /Unknown extension message/);
    assert.equal(h.requests.length, 0);
    assert.equal(h.storage.config, undefined);
  });
  await t.test('get-status and disconnect also accept the extension popup tab', async () => {
    const h = harness();
    Object.assign(h.storage, {config: {token: 'synthetic-secret', clientId: 'private-client-id', tabId: 7, account: 'second'},
      connection: {state: 'offline'}});
    const status = await send(h, {type: 'get-status', refresh: false}, extensionPage);
    assert.equal(status.connection.state, 'offline');
    assert.equal(h.requests.length, 0);
    assert.equal((await send(h, {type: 'disconnect'}, extensionPage)).ok, true);
    assert.equal(h.storage.config, undefined);
  });
});

test('pair refuses when selected tab inspection is unavailable', async () => {
  const h = harness({inspectError: 'Receiving end does not exist'});
  const result = await send(h, pairing());
  assert.ok(result.error);
  assert.equal(h.requests.length, 0);
  assert.equal(h.storage.config, undefined);
  assert.deepEqual(h.alarms, []);
});

test('owner-confirmed pairing repairs a missing receiver on only the selected tab', async () => {
  const h = harness({inspectError: 'Could not establish connection. Receiving end does not exist.',
    scriptingAvailable: true, inspectionAfterInjection: {fresh: true, model: 'Create image', input_protocol: 4}});
  const result = await send(h, pairing());
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(h.scriptInjections)), [{target: {tabId: 7}, files: ['content.js']}]);
  assert.equal(h.requests.find(r => r.url.endsWith('/pair')).body.input_protocol, 4);
  assert.equal(h.tabMessages.some(call => ['image-job', 'image-collect'].includes(call.message.type)), false);
});

test('pair receiver repair fails closed without changing saved config or claiming jobs', async t => {
  for (const options of [{scriptingError: 'Denied'}, {inspectErrorAfterInjection: 'Receiving end does not exist'},
      {inspectError: 'The message port closed before a response was received.'}]) {
    await t.test(JSON.stringify(options), async () => {
      const h = harness({inspectError: 'Receiving end does not exist', scriptingAvailable: true, ...options});
      const config = {token: 'saved-secret', clientId: 'saved-client', tabId: 99};
      h.storage.config = config;
      assert.ok((await send(h, pairing())).error);
      assert.equal(h.storage.config, config);
      assert.equal(h.requests.length, 0);
      assert.ok(h.scriptInjections.length <= 1);
      if (options.inspectError) assert.equal(h.scriptInjections.length, 0);
    });
  }
});

test('explicit cleanup retry waits for the SPA path, preserves the selected tab, and sends no replacement', async () => {
  const cleanup = {job_id: '123e4567e89b12d3a456426614174000', prompt: 'draw once', expected_model: 'Create image', mode: 'create',
    chat_path: '/c/123e4567-e89b-12d3-a456-426614174000'};
  const h = harness({allowCreate: true, settleCleanupRoute: true,
    inspection: {fresh: false, error: 'Existing conversation', input_protocol: 4,
    result_dom: {chat_path: '/'}},
  responses: {pair: {paired: true, account: 'second', identity: 'owner-confirmed, not independently verified',
    cleanup_pending: true, timeout_cleanup_job: cleanup},
    'timeout-cleanup': {state: 'failed', cleanup_status: 'deleted'}}});
  const result = await send(h, pairing({retryTimeoutCleanup: true}));
  await waitForRequest(h, 'timeout-cleanup');
  assert.equal(result.ok, true);
  assert.equal(h.requests[0].body.retry_timeout_cleanup, true);
  assert.equal(Object.hasOwn(h.requests[0].body, 'cleanup_chat_path'), false);
  assert.equal(h.createdTabs[0].url, `https://chatgpt.com${cleanup.chat_path}`);
  assert.equal(h.createdTabs[0].active, false);
  assert.equal(h.cleanupRouteSettled, true);
  assert.deepEqual(h.cleanupInspectionPaths.slice(0, -1), ['', '', '']);
  assert.equal(h.cleanupInspectionPaths.at(-1), cleanup.chat_path);
  assert.equal(h.storage.lastJob.cleanup_status, 'deleted');
  assert.deepEqual(h.removedTabs, [42]);
  assert.ok(h.tabMessages.some(call => call.message.type === 'image-inspect'));
  assert.ok(h.tabMessages.some(call => call.id === 7 && call.message.type === 'image-bind'));
  assert.ok(h.tabMessages.some(call => call.id === 42 && call.message.type === 'image-delete-timeout' &&
    call.message.chatPath === cleanup.chat_path && call.message.jobId === cleanup.job_id));
  assert.ok(h.tabMessages.some(call => call.id === 7 && call.message.type === 'image-prepare'));
  assert.equal(h.tabMessages.some(call => call.id === 42 && call.message.type === 'image-bind'), false);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-job'), false);
  assert.equal(h.requests.some(item => item.url.endsWith('/next')), false);
});

test('successful timeout cleanup never closes the paired tab when it is the cleanup tab', async () => {
  const path = '/c/123e4567-e89b-12d3-a456-426614174000';
  const cleanup = {job_id: '123e4567e89b12d3a456426614174000', prompt: 'draw once', expected_model: 'Create image',
    mode: 'create', chat_path: path};
  const h = harness({allowCreate: true,
    candidateTabs: [{id: 7, url: `https://chatgpt.com${path}`, _timeoutCleanup: true, status: 'complete'}],
    responses: {pair: {paired: true, account: 'second', cleanup_pending: true, timeout_cleanup_job: cleanup},
      'timeout-cleanup': {state: 'failed', cleanup_status: 'deleted'}}});
  const paired = await send(h, pairing());
  await waitForRequest(h, 'timeout-cleanup');
  for (let i = 0; i < 20 && h.storage.connection?.state !== 'ready'; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(paired.ok, true);
  assert.deepEqual(h.removedTabs, []);
  assert.ok(h.tabMessages.some(call => call.id === 7 && call.message.type === 'image-prepare'));
});

test('timeout cleanup challenge stops before deletion and failed ordinary recovery is not retried by polling', async () => {
  const cleanup = {job_id: '123e4567e89b12d3a456426614174000', prompt: 'draw once', expected_model: 'Create image',
    mode: 'create', chat_path: '/c/123e4567-e89b-12d3-a456-426614174000'};
  const h = harness({allowCreate: true, cleanupOwnerAction: true, responses: {
    pair: {paired: true, account: 'second', cleanup_pending: true, timeout_cleanup_job: cleanup},
    'timeout-cleanup': {state: 'failed', cleanup_status: 'timeout_delete_failed'}}});
  const result = await send(h, pairing());
  await waitForRequest(h, 'timeout-cleanup');
  assert.equal(result.ok, true);
  assert.equal(Object.hasOwn(h.requests[0].body, 'retry_timeout_cleanup'), false);
  assert.equal(h.tabMessages.some(call => call.id === 42 && call.message.type === 'image-delete-timeout'), false);
  assert.deepEqual(h.removedTabs, []);
  assert.equal(h.storage.lastJob.cleanup_status, 'timeout_delete_failed');

  h.fireAlarm();
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.requests.filter(item => item.url.endsWith('/timeout-cleanup')).length, 1);
  assert.equal(h.cleanupInspectionPaths.length, 1);
});

test('pair rejects a non-boolean explicit timeout cleanup retry flag before the bridge call', async () => {
  const h = harness();
  const result = await send(h, pairing({retryTimeoutCleanup: 'true'}));
  assert.match(result.error, /Invalid timeout cleanup retry confirmation/);
  assert.equal(h.requests.length, 0);
});

test('startup resumes saved timeout cleanup in its exact separate tab and stops before claiming a job', async () => {
  const job = {job_id: '123e4567e89b12d3a456426614174000', prompt: 'draw once', expected_model: 'Create image',
    mode: 'create', chat_path: '/c/123e4567-e89b-12d3-a456-426614174000'};
  const config = {token: 'x'.repeat(40), clientId: '123e4567-e89b-12d3-a456-426614174001', tabId: 7, account: 'second'};
  const storage = {config, lastJob: {job_id: job.job_id, state: 'failed', cleanup_status: 'timeout_delete_pending', timeout_cleanup_job: job}};
  const h = harness({storage, allowCreate: true, responses: {'timeout-cleanup': {state: 'failed', cleanup_status: 'deleted'}}});
  await waitForRequest(h, 'timeout-cleanup');

  assert.equal(h.createdTabs.length, 1);
  assert.equal(h.createdTabs[0].url, `https://chatgpt.com${job.chat_path}`);
  assert.equal(storage.config.tabId, 7);
  assert.equal(storage.lastJob.cleanup_status, 'deleted');
  assert.ok(h.tabMessages.some(call => call.id === 42 && call.message.type === 'image-delete-timeout'));
  assert.ok(h.tabMessages.some(call => call.id === 7 && call.message.type === 'image-prepare'));
  assert.equal(h.requests.some(item => item.url.endsWith('/pair') || item.url.endsWith('/next')), false);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-job'), false);
});

test('pair surfaces only the vetted current-job blocker text and keeps other server details private', async t => {
  const known = 'finish the current job before pairing again; call wait and do not send again';
  await t.test('known cleanup blocker', async () => {
    const h = harness({httpError: 400, httpErrorBody: {error: known}});
    const result = await send(h, pairing());
    assert.match(result.error, /Call wait; do not send again/);
    assert.match(result.error, /HTTP 400/);
    assert.doesNotMatch(result.error, /x{32}/);
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-prepare'), false);
  });
  await t.test('unknown body is not exposed', async () => {
    const h = harness({httpError: 400, httpErrorBody: {error: 'synthetic-secret private prompt'}});
    const result = await send(h, pairing());
    assert.equal(result.error, 'Local bridge request failed: 400');
    assert.doesNotMatch(result.error, /synthetic-secret|private prompt/);
  });
});

test('owner-confirmed pairing reuses saved token and client id for the second tab only', async () => {
  const config = {token: 'synthetic-saved-token-' + 'x'.repeat(40), clientId: '123e4567-e89b-12d3-a456-426614174001', tabId: 6, account: 'second'};
  const h = harness();
  Object.assign(h.storage, {config});
  const response = await send(h, pairing({token: '', tabId: 7}));

  assert.ok(response.ok, response.error);
  assert.equal(h.requests[0].body.client_id, '123e4567-e89b-12d3-a456-426614174001');
  assert.equal(h.requests[0].body.account, undefined);
  assert.equal(h.requests[0].authorization, 'Bearer ' + config.token);
  assert.equal(h.storage.config.tabId, 7);
  assert.equal(h.storage.config.clientId, '123e4567-e89b-12d3-a456-426614174001');
});

test('saved key reuse still requires explicit owner confirmation', async () => {
  const config = {token: 'synthetic-saved-token-' + 'x'.repeat(40), clientId: '123e4567-e89b-12d3-a456-426614174001', tabId: 6, account: 'second'};
  const h = harness();
  Object.assign(h.storage, {config});
  const response = await send(h, pairing({token: '', confirmedAccount: false, tabId: 7}));

  assert.ok(response.error);
  assert.equal(h.requests.length, 0);
  assert.equal(h.storage.config, config);
});

test('disconnect refuses while a job is active and preserves pairing state', async () => {
  const active = {jobId: 'job-1', tabId: 7};
  const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
  const h = harness({active});
  Object.assign(h.storage, {active, config});
  const result = await send(h, {type: 'disconnect'});
  assert.ok(result.error);
  assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['state']);
  assert.equal(h.storage.config, config);
  assert.equal(h.storage.active, active);
  assert.deepEqual(h.alarms, []);
});

test('poll recovers a terminal active job before claiming the next job', async () => {
  const active = {jobId: 'job-1', tabId: 7};
  const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
  const h = harness({active, state: {state: 'complete'}, next: {job_id: 'job-2'}});
  Object.assign(h.storage, {active, config});

  h.fireAlarm();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['heartbeat', 'state', 'next']);
  assert.equal(h.storage.lastJob.state, 'complete');
  assert.equal(h.storage.active.jobId, 'job-2');
  assert.equal(h.storage.active.tabId, 7);
});

test('poll keeps a nonterminal active job and does not claim another', async () => {
  const active = {jobId: 'job-1', tabId: 7};
  const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
  const h = harness({active, state: {state: 'claimed'}});
  Object.assign(h.storage, {active, config});

  h.fireAlarm();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['heartbeat', 'state']);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-prepare'), false);
  assert.equal(h.storage.active, active);
});

test('server-restart interruption is shown and never replays the claimed job', async () => {
  const active = {jobId: 'job-1', tabId: 7, job: {
    job_id: 'job-1', prompt: 'draw once', expected_model: 'Create image'
  }};
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const h = harness({active, state: {state: 'interrupted', error: 'Server restarted'}});
  Object.assign(h.storage, {active, config});
  h.fireAlarm();
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['heartbeat', 'state']);
  assert.equal(h.storage.active, undefined);
  assert.equal(h.storage.lastJob.state, 'interrupted');
  assert.match(JSON.stringify(h.storage.connection), /interrupted/);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-job'), false);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-prepare'), false);
  assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
});

test('poll reconnects a saved config after offline state and claims only after fresh heartbeat', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const persisted = {};
  const offline = harness({storage: persisted, failures: 1});
  Object.assign(offline.storage, {config});
  offline.fireAlarm();
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

  assert.equal(offline.storage.config, config);
  assert.equal(offline.requests.length, 1);
  assert.equal(offline.requests[0].url.endsWith('/heartbeat'), true);
  assert.equal(offline.requests[0].body.client_id, 'saved-client');
  assert.equal(offline.requests[0].body.account, undefined);
  assert.equal(offline.requests[0].body.tab_ready, true);
  assert.equal(offline.requests[0].body.input_protocol, 2);
  assert.equal(offline.requests[0].body.tab_idle, true);
  assert.equal(offline.requests[0].body.tab_error, '');
  assert.equal(offline.requests[0].body.worker_version, manifest.version);
  assert.equal(offline.requests[0].body.content_receiver, 'available');
  assert.equal(offline.requests[0].body.receiver_error, '');
  assert.equal(offline.requests.some(call => call.url.endsWith('/next')), false);

  const online = harness({next: {}});
  Object.assign(online.storage, {config: persisted.config});
  online.fireAlarm();
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

  assert.equal(online.storage.config, config);
  assert.deepEqual(online.requests.map(call => call.url.split('/').at(-1)), ['heartbeat', 'next']);
  assert.equal(online.requests[0].body.client_id, 'saved-client');
  assert.equal(online.requests[1].body.client_id, 'saved-client');
  assert.equal(online.tabMessages.some(call => call.message.type === 'image-job'), false);
});

test('pair and disconnect refuse mutation while a heartbeat poll is in flight', async t => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  await t.test('pair is blocked while heartbeat is pending', async () => {
    const h = harness({holdPath: '/heartbeat'});
    Object.assign(h.storage, {config});
    h.fireAlarm();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.requests[0].url.endsWith('/heartbeat'), true);

    const response = await send(h, pairing({token: '', tabId: 7}));
    assert.ok(response.error);
    assert.equal(h.requests.some(call => call.url.endsWith('/pair')), false);
    assert.equal(h.storage.config, config);
    h.releaseNetwork();
  });

  await t.test('disconnect is blocked while heartbeat is pending', async () => {
    const h = harness({holdPath: '/heartbeat'});
    Object.assign(h.storage, {config});
    h.fireAlarm();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.requests[0].url.endsWith('/heartbeat'), true);

    const response = await send(h, {type: 'disconnect'});
    assert.ok(response.error);
    assert.equal(h.storage.config, config);
    assert.equal(h.storage.connection, undefined);
    h.releaseNetwork();
  });
});

test('poll waits until in-flight pairing management releases its tab lookup', async () => {
  const h = harness({holdTabLookup: true});
  let pairResponse;
  const pairDone = new Promise(resolve => {
    h.receive(pairing(), {}, value => { pairResponse = value; resolve(value); });
  });
  for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.tabLookups, [7]);

  h.fireAlarm();
  for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.requests.length, 0);
  assert.equal(h.tabMessages.length, 0);

  h.releaseTabLookup();
  await pairDone;
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(pairResponse.ok, true);
  assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['pair', 'heartbeat', 'next']);
});

test('missing or wrong-domain paired tab heartbeats not-ready and never polls or prepares', async t => {
  for (const [name, options] of [
    ['missing tab', {tabExists: false}],
    ['wrong domain', {tabUrl: 'https://example.com/'}]
  ]) await t.test(name, async () => {
    const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
    const h = harness(options);
    Object.assign(h.storage, {config});
    h.fireAlarm();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
    assert.equal(h.requests[0].url.endsWith('/heartbeat'), true);
    assert.equal(h.requests[0].body.tab_ready, false);
    assert.equal(h.requests[0].body.worker_version, manifest.version);
    assert.equal(h.requests[0].body.content_receiver, name === 'missing tab' ? 'tab_missing' : 'wrong_origin');
    assert.equal(h.requests[0].body.receiver_error, name === 'missing tab' ? 'tab_missing' : 'wrong_origin');
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-job'), false);
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-prepare'), false);
    assert.equal(h.storage.config, config);
    assert.equal(h.storage.connection.state, 'needs_tab');
  });
});

test('a missing saved tab rebinds only a single matching client marker', async t => {
  const clientId = '123e4567-e89b-12d3-a456-426614174001';
  const config = {token: 'synthetic-token', clientId, tabId: 7, account: 'second'};
  const chatgpt = id => ({id, url: 'https://chatgpt.com/'});

  await t.test('one matching tab becomes the paired tab and can receive work', async () => {
    const h = harness({tabExists: false, candidateTabs: [chatgpt(9)], identities: {9: clientId}, next: {}});
    Object.assign(h.storage, {config: {...config}});
    h.fireAlarm();
    for (let i = 0; i < 20 && h.storage.config.tabId !== 9; i++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(h.storage.config.tabId, 9);
    assert.equal(h.storage.config.clientId, clientId);
    const heartbeats = h.requests.filter(call => call.url.endsWith('/heartbeat'));
    assert.equal(heartbeats[0].body.tab_recovery, 'none');
    assert.equal(heartbeats[0].body.tab_ready, false);
    const heartbeat = heartbeats.at(-1).body;
    assert.equal(heartbeat.tab_recovery, 'rebound');
    assert.equal(heartbeat.chatgpt_tabs, 1);
    assert.equal(heartbeat.content_receiver, 'available');
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-identity' && call.id === 9), true);
    assert.equal(JSON.stringify(h.tabMessages).includes('https://'), false);
    assert.equal(h.storage.connection.state, 'ready');
  });

  await t.test('a matching tab is not rebound before the saved bridge credential is accepted', async () => {
    const h = harness({tabExists: false, candidateTabs: [chatgpt(9)], identities: {9: clientId}, httpError: 401});
    Object.assign(h.storage, {config: {...config}});
    h.fireAlarm();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(h.storage.config.tabId, 7);
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].body.tab_id, 9);
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-inspect' ||
      call.message.type === 'image-prepare' || call.message.type === 'image-job'), false);
    assert.equal(h.storage.connection.state, 'needs_pairing');
  });

  await t.test('an active job prevents matching-marker tab rebind', async () => {
    const active = {jobId: 'open-job', tabId: 7};
    const h = harness({tabExists: false, active, candidateTabs: [chatgpt(9)], identities: {9: clientId}});
    Object.assign(h.storage, {config: {...config}, active});
    h.fireAlarm();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(h.storage.config.tabId, 7);
    assert.equal(h.requests[0].body.tab_recovery, 'unmatched');
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-inspect' ||
      call.message.type === 'image-prepare' || call.message.type === 'image-job'), false);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
  });

  await t.test('exact marker recovers among unrelated ChatGPT tabs', async () => {
    const h = harness({tabExists: false, candidateTabs: [chatgpt(8), chatgpt(9)], identities: {8: clientId, 9: ''}});
    Object.assign(h.storage, {config: {...config}});
    h.fireAlarm();
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.storage.config.tabId, 8);
    assert.equal(h.requests[0].body.chatgpt_tabs, 2);
    assert.equal(h.tabMessages.some(call => call.id === 9 && call.message.type !== 'image-identity'), false);
    assert.equal(h.tabMessages.some(call => call.id === 8 && call.message.type === 'image-inspect'), true);
  });
  await t.test('open cleanup blocks sole-tab rebinding', async () => {
    const storage = {lastJob: {state: 'complete', cleanup_status: 'pending'}};
    const h = harness({tabExists: false, candidateTabs: [chatgpt(9)], identities: {9: ''}, storage});
    Object.assign(storage, {config: {...config}});
    h.fireAlarm();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(storage.config.tabId, 7);
    assert.equal(h.requests[0].body.tab_recovery, 'unmatched');
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-bind' ||
      call.message.type === 'image-inspect' || call.message.type === 'image-prepare'), false);
  });

  await t.test('one unmarked tab is rebound after authenticated restart recovery and prepared without claiming work — now rejected for ownership safety', async () => {
    const h = harness({tabExists: false, candidateTabs: [chatgpt(9)],
      identities: {9: ''}});
    Object.assign(h.storage, {config: {...config}});
    h.fireAlarm();
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.storage.config.tabId, 7);
    assert.equal(h.requests[0].body.tab_recovery, 'unmatched');
    assert.equal(h.tabMessages.some(call => ['image-bind', 'image-inspect', 'image-prepare', 'image-job'].includes(call.message.type)), false);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
    assert.equal(h.storage.connection.state, 'needs_relink');
  });
  await t.test('a reused saved tab id recovers the sole ChatGPT tab after authenticated heartbeat — now rejected for ownership safety', async () => {
    const h = harness({tabExists: false, candidateTabs: [chatgpt(9)],
      identities: {9: '123e4567-e89b-12d3-a456-426614174099'}});
    Object.assign(h.storage, {config: {...config}});
    h.fireAlarm();
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.storage.config.tabId, 7);
    assert.equal(h.requests[0].body.tab_recovery, 'unmatched');
    assert.equal(h.tabMessages.some(call => ['image-bind', 'image-inspect', 'image-prepare', 'image-job'].includes(call.message.type)), false);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
    assert.equal(h.storage.connection.state, 'needs_relink');
  });
  await t.test('multiple unmarked tabs stay unmatched', async () => {
    const h = harness({tabExists: false, candidateTabs: [chatgpt(8), chatgpt(9)], identities: {8: '', 9: ''}, next: {job_id: 'job-1'}});
    Object.assign(h.storage, {config: {...config}});
    h.fireAlarm();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(h.storage.config.tabId, 7);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-bind' || call.message.type === 'image-prepare'), false);
    const heartbeat = h.requests[0].body;
    assert.equal(heartbeat.tab_recovery, 'unmatched');
    assert.equal(heartbeat.chatgpt_tabs, 2);
    assert.equal(heartbeat.content_receiver, 'tab_missing');
    assert.equal(h.storage.connection.state, 'needs_relink');
  });

  await t.test('an open job prevents sole unmarked tab rebind', async () => {
    const active = {jobId: 'open-job', tabId: 7};
    const h = harness({tabUrl: 'https://example.com/', active, candidateTabs: [chatgpt(9)], identities: {9: ''}});
    Object.assign(h.storage, {config: {...config}, active});
    h.fireAlarm();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(h.storage.config.tabId, 7);
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-bind' || call.message.type === 'image-prepare'), false);
    assert.equal(h.requests[0].body.tab_recovery, 'unmatched');
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
  });

  await t.test('two matching markers are ambiguous and are not adopted', async () => {
    const h = harness({tabExists: false, candidateTabs: [chatgpt(8), chatgpt(9)],
      identities: {8: clientId, 9: clientId}, next: {job_id: 'job-1'}});
    Object.assign(h.storage, {config: {...config}});
    h.fireAlarm();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(h.storage.config.tabId, 7);
    assert.equal(h.requests[0].body.tab_recovery, 'unmatched');
    assert.equal(h.requests[0].body.chatgpt_tabs, 2);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
  });

  await t.test('a stale client marker is rebound only after authenticated single-tab recovery — now rejected for ownership safety', async () => {
    const h = harness({tabExists: false, candidateTabs: [chatgpt(9)],
      identities: {9: '123e4567-e89b-12d3-a456-426614174099'}});
    Object.assign(h.storage, {config: {...config}});
    h.fireAlarm();
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.storage.config.tabId, 7);
    assert.equal(h.requests[0].body.tab_recovery, 'unmatched');
    assert.equal(h.tabMessages.some(call => ['image-bind', 'image-inspect', 'image-prepare', 'image-job'].includes(call.message.type)), false);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
    assert.equal(h.storage.connection.state, 'needs_relink');
  });
  await t.test('a stale marker is not rebound when the saved pairing heartbeat is rejected — now rejected for ownership safety', async () => {
    const h = harness({tabExists: false, candidateTabs: [chatgpt(9)],
      identities: {9: '123e4567-e89b-12d3-a456-426614174099'}});
    Object.assign(h.storage, {config: {...config}});
    h.fireAlarm();
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.storage.config.tabId, 7);
    assert.equal(h.requests[0].body.tab_recovery, 'unmatched');
    assert.equal(h.tabMessages.some(call => ['image-bind', 'image-inspect', 'image-prepare', 'image-job'].includes(call.message.type)), false);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
    assert.equal(h.storage.connection.state, 'needs_relink');
  });

  await t.test('tab replacement keeps the same pairing without a new code', async () => {
    const h = harness({tabExists: false, candidateTabs: [chatgpt(11)], identities: {11: clientId}, next: {}});
    Object.assign(h.storage, {config: {...config}});
    await h.replaceTab(11, 7);
    assert.equal(h.storage.config.tabId, 7);
    h.fireAlarm();
    for (let i = 0; i < 10 && h.storage.config.tabId !== 11; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.storage.config.tabId, 11);
    assert.equal(h.storage.config.token, config.token);
    h.fireAlarm();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.requests[0].body.tab_ready, false);
    assert.equal(h.requests.at(-2).body.content_receiver, 'available');
    assert.equal(h.tabLookups.at(-1), 11);
  });
});

test('restored candidates recover missing receivers without guessing ownership', async t => {
  const clientId = '123e4567-e89b-12d3-a456-426614174001';
  const config = {token: 'synthetic-token', clientId, tabId: 7, account: 'second'};
  const noReceiver = 'Could not establish connection. Receiving end does not exist.';
  const chatgpt = id => ({id, url: 'https://chatgpt.com/', status: 'complete'});
  const settle = async h => {
    h.fireAlarm();
    for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve));
  };
  const make = options => {
    const h = harness({tabExists: false, scriptingAvailable: true,
      candidateTabs: [chatgpt(9)], identities: {9: clientId}, identityErrors: {9: noReceiver}, ...options});
    Object.assign(h.storage, {config: {...config}});
    return h;
  };
  const assertNoWork = h => {
    assert.equal(h.tabMessages.some(call => !['image-identity', 'image-inspect'].includes(call.message.type)), false);
    assert.equal(h.requests.some(call => ['/pair', '/result', '/cleanup', '/timeout-cleanup'].some(route => call.url.endsWith(route))), false);
    assert.equal(h.createdTabs.length, 0);
    assert.equal(h.removedTabs.length, 0);
  };

  await t.test('changed restored ID with preserved marker rebinds after bundled listener injection', async () => {
    const h = make();
    await settle(h);
    assert.deepEqual(JSON.parse(JSON.stringify(h.scriptInjections)), [{target: {tabId: 9}, files: ['content.js']}]);
    assert.deepEqual(h.tabMessages.slice(0, 3).map(call => call.message.type),
      ['image-identity', 'image-identity', 'image-inspect']);
    assert.deepEqual(h.storage.config, {...config, tabId: 9});
    assert.equal(h.requests[0].body.tab_id, 9);
    assert.equal(h.requests[0].body.tab_ready, false);
    assert.equal(h.requests.find(call => call.body.tab_recovery === 'rebound').body.content_receiver, 'available');
    await settle(h);
    assert.equal(h.scriptInjections.length, 1);
    assertNoWork(h);
  });

  for (const [name, identities, candidateTabs] of [
    ['marker absent after restart', {9: ''}, [chatgpt(9)]],
    ['different marker', {9: '123e4567-e89b-12d3-a456-426614174099'}, [chatgpt(9)]],
    ['duplicate restored markers', {8: clientId, 9: clientId}, [chatgpt(8), chatgpt(9)]]
  ]) await t.test(name, async () => {
    const h = make({identities, candidateTabs, identityErrors: {8: noReceiver, 9: noReceiver}});
    await settle(h);
    await settle(h);
    assert.equal(h.storage.config.tabId, 7);
    assert.equal(h.scriptInjections.length, candidateTabs.length);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
    assert.equal(h.requests.at(-1).body.tab_recovery, 'unmatched');
    assertNoWork(h);
  });

  for (const error of ['The message port closed before a response was received.', 'Unexpected private failure'])
    await t.test('other identity failure does not trigger injection: ' + error, async () => {
      const h = make({identityErrors: {9: error}});
      await settle(h);
      assert.equal(h.scriptInjections.length, 0);
      assert.equal(h.storage.config.tabId, 7);
      assertNoWork(h);
    });

  for (const options of [
    {scriptingError: 'permission denied'},
    {identityErrorsAfterInjection: {9: noReceiver}},
    {scriptingAvailable: false},
    {candidateTabs: [{...chatgpt(9), discarded: true}]}
  ]) await t.test('unrecoverable receiver is bounded across polls: ' + JSON.stringify(options), async () => {
    const h = make(options);
    for (let i = 0; i < 4; i++) await settle(h);
    assert.equal(h.scriptInjections.length, options.scriptingAvailable === false || options.candidateTabs ? 0 : 1);
    assert.equal(h.storage.config.tabId, 7);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
    assertNoWork(h);
  });

  for (const storage of [
    {active: {jobId: 'open-job', tabId: 7}},
    {lastJob: {state: 'complete', cleanup_status: 'pending'}}
  ]) await t.test('open work blocks candidate reinjection and replacement adoption: ' + JSON.stringify(storage), async () => {
    const h = make({storage});
    await h.replaceTab(9, 7);
    await settle(h);
    assert.equal(h.scriptInjections.length, 0);
    assert.equal(h.storage.config.tabId, 7);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
    assertNoWork(h);
  });

  await t.test('replacement notification cannot adopt an unmarked tab', async () => {
    const h = make({identities: {9: ''}});
    await h.replaceTab(9, 7);
    assert.equal(h.storage.config.tabId, 7);
    await settle(h);
    assert.equal(h.storage.config.tabId, 7);
    assertNoWork(h);
  });

  await t.test('candidate churn has a total twenty-injection worker lifetime budget', async () => {
    const candidateTabs = [chatgpt(9)];
    const identityErrors = {9: noReceiver};
    const h = make({candidateTabs, identities: {}, identityErrors});
    for (let id = 9; id < 32; id++) {
      candidateTabs[0] = chatgpt(id);
      identityErrors[id] = noReceiver;
      await settle(h);
    }
    assert.equal(h.scriptInjections.length, 20);
    assert.equal(h.storage.config.tabId, 7);
    assertNoWork(h);
  });

  await t.test('more than twenty candidates cannot hide a duplicate outside the scan bound', async () => {
    const candidateTabs = Array.from({length: 21}, (_, i) => chatgpt(i + 8));
    const h = make({candidateTabs, identities: {8: clientId, 28: clientId}, identityErrors: {}});
    await settle(h);
    assert.equal(h.storage.config.tabId, 7);
    assert.equal(h.scriptInjections.length, 0);
    assertNoWork(h);
  });
});

test('zero ChatGPT tabs open one recovery tab and never spend a job when that tab is blocked', async t => {
  const clientId = '123e4567-e89b-12d3-a456-426614174001';
  const config = {token: 'synthetic-token', clientId, tabId: 7, account: 'second'};

  await t.test('one new tab is bound and a later poll does not open another', async () => {
    const h = harness({tabExists: false, allowCreate: true, next: {}});
    Object.assign(h.storage, {config: {...config}});
    h.fireAlarm();
    for (let i = 0; i < 20 && h.storage.config.tabId !== 42; i++) await new Promise(resolve => setImmediate(resolve));
    h.fireAlarm();
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(h.createdTabs.length, 1);
    assert.equal(h.createdTabs[0].url, 'https://chatgpt.com/');
    assert.equal(h.createdTabs[0].active, false);
    assert.equal(h.storage.config.tabId, 42);
    assert.equal(h.storage.config.clientId, clientId);
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-bind' && call.message.clientId === clientId), true);
    assert.equal(h.requests.some(call => call.url.endsWith('/pair')), false);
    assert.equal(h.requests.filter(call => call.url.endsWith('/next')).length, 2);
    assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
  });

  await t.test('several open tabs stay ambiguous and no tab is created', async () => {
    const h = harness({tabExists: false, allowCreate: true, candidateTabs: [
      {id: 8, url: 'https://chatgpt.com/'}, {id: 9, url: 'https://chatgpt.com/'}], next: {job_id: 'job-1'}});
    Object.assign(h.storage, {config: {...config}});
    h.fireAlarm();
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.createdTabs.length, 0);
    assert.equal(h.storage.config.tabId, 7);
    assert.equal(h.requests[0].body.tab_recovery, 'unmatched');
    assert.equal(h.requests[0].body.chatgpt_tabs, 2);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
    assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
  });

  await t.test('an active job does not open a replacement tab', async () => {
    const h = harness({tabExists: false, allowCreate: true, active: {jobId: 'old-job', tabId: 7},
      state: {state: 'claimed', expected_model: 'Create image'}});
    Object.assign(h.storage, {config: {...config}});
    h.fireAlarm();
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.createdTabs.length, 0);
    assert.equal(h.storage.config.tabId, 7);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
  });

  await t.test('open cleanup does not open a replacement tab', async () => {
    const storage = {config: {...config}, lastJob: {state: 'complete', cleanup_status: 'pending'}};
    const h = harness({tabExists: false, allowCreate: true, storage});
    h.fireAlarm();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(h.createdTabs.length, 0);
    assert.equal(h.requests[0].body.tab_recovery, 'none');
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
  });

  await t.test('verification on the opened tab does not claim or fail the queued job', async () => {
    const h = harness({tabExists: false, allowCreate: true, next: {job_id: 'job-1'},
      inspection: {error: 'Owner action required: complete verification in ChatGPT. Nothing was submitted.', input_protocol: 4, idle: false}});
    Object.assign(h.storage, {config: {...config}});
    h.fireAlarm();
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.createdTabs.length, 1);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
    assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-job' || call.message.type === 'image-prepare'), false);
    assert.match(h.requests[0].body.tab_error, /^Owner action required/);
    assert.equal(h.storage.connection.state, 'needs_tab');
  });
});

test('a cached recovery tab is reused only with its original origin and exact marker', async t => {
  const clientId = '123e4567-e89b-12d3-a456-426614174001';
  const config = {token: 'synthetic-token', clientId, tabId: 7, account: 'second'};
  for (const [name, url, marker, expected] of [
    ['same marked tab', 'https://chatgpt.com/', clientId, 42],
    ['navigated elsewhere', 'https://example.com/', clientId, null],
    ['redacted origin', '', clientId, null],
    ['missing marker', 'https://chatgpt.com/', '', null],
    ['different marker', 'https://chatgpt.com/', '123e4567-e89b-12d3-a456-426614174099', null]
  ]) await t.test(name, async () => {
    const candidateTabs = [], identities = {42: marker};
    const h = harness({tabExists: false, allowCreate: true, candidateTabs, identities});
    assert.equal((await h.openRecoveryTab(config)).id, 42);
    candidateTabs[0].url = url;
    const reused = await h.openRecoveryTab(config);
    assert.equal(reused?.id ?? null, expected);
    assert.equal(h.createdTabs.length, 1);
    assert.equal(h.tabMessages.filter(call => call.message.type === 'image-bind').length, 1);
    assert.equal(h.removedTabs.length, 0);
  });

  await t.test('closed cached tab does not permanently prevent a replacement', async () => {
    const candidateTabs = [];
    const h = harness({tabExists: false, allowCreate: true, candidateTabs});
    await h.openRecoveryTab(config);
    candidateTabs.length = 0;
    assert.equal((await h.openRecoveryTab(config)).id, 42);
    assert.equal(h.createdTabs.length, 2);
  });
});

test('old content replies remain available at protocol 0 and app-level content errors stay in tab_error', async t => {
  await t.test('old content protocol', async () => {
    const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
    const h = harness({inspection: {fresh: true, model: 'Create image'}, next: {}});
    Object.assign(h.storage, {config});
    h.fireAlarm();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

    const heartbeat = h.requests.find(call => call.url.endsWith('/heartbeat')).body;
    assert.equal(heartbeat.worker_version, manifest.version);
    assert.equal(heartbeat.content_receiver, 'available');
    assert.equal(heartbeat.receiver_error, '');
    assert.equal(heartbeat.input_protocol, 0);
    assert.equal(heartbeat.tab_idle, null);
    assert.equal(heartbeat.tab_ready, true);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), true);
  });

  await t.test('new content app-level error', async () => {
    const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
    const contentError = 'Preserve the draft or running work. Nothing was submitted.';
    const h = harness({inspection: {error: contentError, input_protocol: 2, idle: false}, next: {}});
    Object.assign(h.storage, {config});
    h.fireAlarm();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

    const heartbeat = h.requests.find(call => call.url.endsWith('/heartbeat')).body;
    assert.equal(heartbeat.worker_version, manifest.version);
    assert.equal(heartbeat.content_receiver, 'available');
    assert.equal(heartbeat.receiver_error, '');
    assert.equal(heartbeat.input_protocol, 2);
    assert.equal(heartbeat.tab_idle, false);
    assert.equal(heartbeat.tab_ready, false);
    assert.equal(heartbeat.tab_error, contentError);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), true);
  });
});

test('receiver failures are classified and never claim a queued job', async t => {
  const cases = [
    ['no receiver', {inspectError: 'Could not establish connection. Receiving end does not exist.'}, 'unavailable', 'no_receiver'],
    ['closed port', {inspectError: 'The message port closed before a response was received.'}, 'unavailable', 'port_closed'],
    ['unknown native error', {inspectError: 'native-private-error-should-not-leak'}, 'unavailable', 'message_failed'],
    ['invalid inspection reply', {inspection: {}}, 'invalid_reply', 'invalid_reply']
  ];
  for (const [name, options, receiver, errorCode] of cases) await t.test(name, async () => {
    const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
    const h = harness({...options, next: {job_id: 'job-1'}});
    Object.assign(h.storage, {config});
    h.fireAlarm();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

    const heartbeat = h.requests.find(call => call.url.endsWith('/heartbeat')).body;
    assert.equal(heartbeat.worker_version, manifest.version);
    assert.equal(heartbeat.content_receiver, receiver);
    assert.equal(heartbeat.receiver_error, errorCode);
    assert.equal(heartbeat.tab_ready, false);
    assert.equal(heartbeat.input_protocol, 0);
    assert.equal(heartbeat.tab_idle, null);
    assert.equal(heartbeat.upload_dom, null);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
    assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-prepare' || call.message.type === 'image-job'), false);
    assert.equal(JSON.stringify(heartbeat).includes('native-private-error-should-not-leak'), false);
  });
});

test('heartbeat forwards only an exact bounded upload DOM diagnostic and preserves unknown as null', async t => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const settle = async h => {
    h.fireAlarm();
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  };

  await t.test('valid exact-shape counts are forwarded', async () => {
    const diagnostic = uploadDom();
    const h = harness({inspection: {fresh: true, model: 'Create image', input_protocol: 3, idle: true,
      upload_dom: diagnostic}, next: {}});
    Object.assign(h.storage, {config});
    await settle(h);
    const heartbeat = h.requests.find(call => call.url.endsWith('/heartbeat')).body;
    assert.deepEqual(heartbeat.upload_dom, diagnostic);
  });

  const invalid = [
    ['extra untrusted text', {...uploadDom(), page_url: 'https://private.invalid/path'}],
    ['missing field', Object.fromEntries(Object.entries(uploadDom()).slice(1))],
    ['boolean count', {...uploadDom(), file_inputs: true}],
    ['out-of-range count', {...uploadDom(), attachment_cards: 10001}],
    ['array', [uploadDom()]],
  ];
  for (const [name, upload_dom] of invalid) await t.test(name, async () => {
    const h = harness({inspection: {fresh: true, model: 'Create image', input_protocol: 3, idle: true, upload_dom}, next: {}});
    Object.assign(h.storage, {config});
    await settle(h);
    const heartbeat = h.requests.find(call => call.url.endsWith('/heartbeat')).body;
    assert.equal(heartbeat.upload_dom, null);
    assert.equal(JSON.stringify(heartbeat).includes('private.invalid'), false);
  });

  await t.test('no receiver leaves upload shape unknown instead of reporting fake zeroes', async () => {
    const h = harness({inspectError: 'Could not establish connection. Receiving end does not exist.', next: {}});
    Object.assign(h.storage, {config});
    await settle(h);
    const heartbeat = h.requests.find(call => call.url.endsWith('/heartbeat')).body;
    assert.equal(heartbeat.content_receiver, 'unavailable');
    assert.equal(heartbeat.receiver_error, 'no_receiver');
    assert.equal(heartbeat.upload_dom, null);
  });
});

test('heartbeat forwards only bounded result DOM counts and a validated chat path', async t => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const settle = async h => {
    h.fireAlarm();
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  };

  await t.test('valid exact-shape counts and path are forwarded without page text', async () => {
    const diagnostic = resultDom();
    const h = harness({inspection: {fresh: true, model: 'Create image', input_protocol: 4, idle: true,
      result_dom: diagnostic}, next: {}});
    Object.assign(h.storage, {config});
    await settle(h);

    const heartbeat = h.requests.find(call => call.url.endsWith('/heartbeat')).body;
    assert.deepEqual(heartbeat.result_dom, diagnostic);
    assert.deepEqual(Object.keys(heartbeat.result_dom).sort(), Object.keys(diagnostic).sort());
    assert.equal(JSON.stringify(heartbeat.result_dom).includes('assistant reply'), false);
    assert.equal(JSON.stringify(heartbeat).includes('image_src'), false);
  });

  for (const [name, result_dom] of [
    ['extra page text', {...resultDom(), assistant_text: 'private conversation'}],
    ['invalid chat path', resultDom({chat_path: 'https://chatgpt.com/c/private'})],
    ['missing field', Object.fromEntries(Object.entries(resultDom()).slice(1))],
    ['boolean count', resultDom({assistant_images: true})],
    ['out-of-range count', resultDom({conversation_images: 10001})],
    ['array', [resultDom()]]
  ]) await t.test(name, async () => {
    const h = harness({inspection: {fresh: true, model: 'Create image', input_protocol: 4, idle: true,
      result_dom}, next: {}});
    Object.assign(h.storage, {config});
    await settle(h);

    const heartbeat = h.requests.find(call => call.url.endsWith('/heartbeat')).body;
    assert.equal(heartbeat.result_dom, null);
    assert.equal(JSON.stringify(heartbeat).includes('private conversation'), false);
  });
});

test('heartbeat forwards only the bounded prompt DOM diagnostic and preserves unknown as null', async t => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const settle = async h => {
    h.fireAlarm();
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  };

  await t.test('valid exact-shape prompt and label metadata is forwarded', async () => {
    const diagnostic = promptDom();
    const h = harness({inspection: {fresh: true, model: 'Create image', input_protocol: 4, idle: true,
      prompt_dom: diagnostic}, next: {}});
    Object.assign(h.storage, {config});
    await settle(h);

    const heartbeat = h.requests.find(call => call.url.endsWith('/heartbeat')).body;
    assert.deepEqual(heartbeat.prompt_dom, diagnostic);
    assert.deepEqual(Object.keys(heartbeat.prompt_dom).sort(), Object.keys(diagnostic).sort());
    assert.equal(JSON.stringify(heartbeat).includes('private prompt text'), false);
  });

  const invalid = [
    ['extra raw prompt text field', {...promptDom(), prompt: 'private prompt text'}],
    ['out-of-range body length', promptDom({body_chars: 100001})],
    ['out-of-range label count', promptDom({label_count: 10001})],
    ['mismatched label count', promptDom({label_count: 0})],
    ['unrecognized tag', promptDom({labels: [{...promptDom().labels[0], tag: 'CUSTOM-ELEMENT'}]})],
    ['extra raw text in a label', promptDom({labels: [{...promptDom().labels[0], text: 'private prompt text'}]})],
    ['nonboolean label flag', promptDom({labels: [{...promptDom().labels[0], matched_chip: 'true'}]})],
    ['array', [promptDom()]]
  ];
  for (const [name, prompt_dom] of invalid) await t.test(name, async () => {
    const h = harness({inspection: {fresh: true, model: 'Create image', input_protocol: 4, idle: true,
      prompt_dom}, next: {}});
    Object.assign(h.storage, {config});
    await settle(h);

    const heartbeat = h.requests.find(call => call.url.endsWith('/heartbeat')).body;
    assert.equal(heartbeat.prompt_dom, null);
    assert.equal(JSON.stringify(heartbeat).includes('private prompt text'), false);
  });

  await t.test('old inspection reply without prompt DOM remains unknown', async () => {
    const h = harness({inspection: {fresh: true, model: 'Create image', input_protocol: 4, idle: true}, next: {}});
    Object.assign(h.storage, {config});
    await settle(h);

    const heartbeat = h.requests.find(call => call.url.endsWith('/heartbeat')).body;
    assert.equal(heartbeat.prompt_dom, null);
  });

  await t.test('unavailable old receiver leaves prompt DOM unknown', async () => {
    const h = harness({inspectError: 'Could not establish connection. Receiving end does not exist.', next: {}});
    Object.assign(h.storage, {config});
    await settle(h);

    const heartbeat = h.requests.find(call => call.url.endsWith('/heartbeat')).body;
    assert.equal(heartbeat.content_receiver, 'unavailable');
    assert.equal(heartbeat.prompt_dom, null);
  });
});

test('only a known no-receiver condition gets one exact-target reinjection attempt', async t => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const noReceiver = 'Could not establish connection. Receiving end does not exist.';
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };

  await t.test('reinjection restores protocol 2 and sends no content job', async () => {
    const h = harness({inspectError: noReceiver, scriptingAvailable: true,
      inspectionAfterInjection: {fresh: true, model: 'Create image', input_protocol: 2, idle: true}, next: {}});
    Object.assign(h.storage, {config});
    h.fireAlarm();
    await settle();

    assert.deepEqual(JSON.parse(JSON.stringify(h.scriptInjections)), [{target: {tabId: 7}, files: ['content.js']}]);
    assert.deepEqual(h.tabMessages.map(call => call.message.type), ['image-inspect', 'image-inspect']);
    const heartbeat = h.requests.find(call => call.url.endsWith('/heartbeat')).body;
    assert.equal(heartbeat.worker_version, manifest.version);
    assert.equal(heartbeat.content_receiver, 'available');
    assert.equal(heartbeat.receiver_error, '');
    assert.equal(heartbeat.input_protocol, 2);
    assert.equal(heartbeat.tab_idle, true);
    assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['heartbeat', 'next']);
    assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
    assert.equal(h.tabMessages.some(call => ['image-prepare', 'image-job', 'image-delete'].includes(call.message.type)), false);
    assert.equal(JSON.stringify(h.scriptInjections).includes('synthetic-token'), false);
    assert.equal(JSON.stringify(h.scriptInjections).includes('saved-client'), false);
    assert.equal(h.reloadCalls, 0);
  });

  await t.test('content-level draft guard response survives reinjection', async () => {
    const reason = 'Preserve the draft or running work. Nothing was submitted.';
    const h = harness({inspectError: noReceiver, scriptingAvailable: true,
      inspectionAfterInjection: {error: reason, input_protocol: 2, idle: false}, next: {}});
    Object.assign(h.storage, {config});
    h.fireAlarm();
    await settle();

    const heartbeat = h.requests.find(call => call.url.endsWith('/heartbeat')).body;
    assert.equal(heartbeat.content_receiver, 'available');
    assert.equal(heartbeat.receiver_error, '');
    assert.equal(heartbeat.input_protocol, 2);
    assert.equal(heartbeat.tab_idle, false);
    assert.equal(heartbeat.tab_ready, false);
    assert.equal(heartbeat.tab_error, reason);
    assert.deepEqual(h.tabMessages.map(call => call.message.type), ['image-inspect', 'image-inspect']);
    assert.equal(h.scriptInjections.length, 1);
    assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
  });

  const cases = [
    ['missing scripting API', {inspectError: noReceiver}, 0],
    ['denied scripting API', {inspectError: noReceiver, scriptingAvailable: true, scriptingError: 'private native failure'}, 1],
    ['wrong origin', {tabUrl: 'https://example.com/', inspectError: noReceiver, scriptingAvailable: true}, 0],
    ['closed message port', {inspectError: 'The message port closed before a response was received.', scriptingAvailable: true}, 0]
  ];
  for (const [name, options, expectedInjections] of cases) await t.test(name, async () => {
    const h = harness({...options, next: {job_id: 'must-not-claim'}});
    Object.assign(h.storage, {config});
    h.fireAlarm();
    await settle();

    assert.equal(h.scriptInjections.length, expectedInjections);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
    assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
    assert.equal(h.tabMessages.some(call => ['image-prepare', 'image-job', 'image-delete'].includes(call.message.type)), false);
    assert.equal(JSON.stringify(h.requests).includes('private native failure'), false);
    assert.equal(h.reloadCalls, 0);
  });

  await t.test('a failed injection is not retried in this worker lifecycle', async () => {
    const h = harness({inspectError: noReceiver, scriptingAvailable: true, scriptingError: 'private native failure'});
    Object.assign(h.storage, {config});
    h.fireAlarm();
    await settle();
    h.fireAlarm();
    await settle();

    assert.deepEqual(JSON.parse(JSON.stringify(h.scriptInjections)), [{target: {tabId: 7}, files: ['content.js']}]);
    assert.equal(h.requests.filter(call => call.url.endsWith('/heartbeat')).length, 2);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
    assert.equal(JSON.stringify(h.requests).includes('private native failure'), false);
    assert.equal(h.reloadCalls, 0);
  });

  await t.test('a redacted paired-tab URL is reinjected without a manual refresh', async () => {
    const h = harness({tabUrlRedacted: true, inspectError: noReceiver, scriptingAvailable: true,
      inspectionAfterInjection: {fresh: true, model: 'Create image', input_protocol: 4, idle: true}, next: {}});
    Object.assign(h.storage, {config});
    h.fireAlarm();
    await settle();

    assert.equal(h.scriptInjections.length, 1);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), true);
    assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
  });

  await t.test('an active job still gets its dead content script back and is not resent', async () => {
    const h = harness({inspectError: noReceiver, scriptingAvailable: true,
      inspectionAfterInjection: {fresh: true, model: 'Create image', input_protocol: 4, idle: true},
      active: {jobId: 'old-job', tabId: 7}, state: {state: 'claimed', job_id: 'old-job'},
      next: {job_id: 'must-not-claim'}});
    Object.assign(h.storage, {config});
    h.fireAlarm();
    await settle();

    assert.equal(h.scriptInjections.length, 1);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-collect'), false);
  });
});

test('a claimed job saves a finished visible assistant image without sending again', async () => {
  const h = harness({
    inspection: {fresh: false, error: 'Existing conversation preserved; inspect its job result instead of submitting again',
      input_protocol: 4, idle: false, result_dom: resultDom({assistant_images: 1, conversation_images: 2})},
    active: {jobId: 'job-1', tabId: 7, job: {job_id: 'job-1', prompt: 'draw', expected_model: 'Create image', mode: 'create'}},
    state: {state: 'claimed', job_id: 'job-1'}
  });
  Object.assign(h.storage, {config: {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'}});
  h.fireAlarm();
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  h.fireAlarm();
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));

  const collects = h.tabMessages.filter(call => call.message.type === 'image-collect');
  assert.equal(collects.length, 1);
  assert.equal(collects[0].message.job.visible_output_only, true);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-job' || call.message.type === 'image-prepare'), false);
  assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
});

test('a claimed preflight or recovery does not auto-collect a finished page', async () => {
  for (const job of [
    {job_id: 'job-1', prompt: 'draw', expected_model: 'Create image', mode: 'create', preflight_only: true},
    {job_id: 'job-1', prompt: 'draw', expected_model: 'Create image', mode: 'create', collect_only: true}
  ]) {
    const h = harness({
      inspection: {fresh: false, error: 'Existing conversation preserved; inspect its job result instead of submitting again',
        input_protocol: 4, idle: false, result_dom: resultDom({assistant_images: 1, conversation_images: 2})},
      active: {jobId: 'job-1', tabId: 7, job},
      state: {state: 'claimed', job_id: 'job-1'}
    });
    Object.assign(h.storage, {config: {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'}});
    h.fireAlarm();
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(h.tabMessages.some(call => call.message.type === 'image-collect'), false);
    assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
  }
});

test('a URL-redacted paired tab is checked through its content script before claiming', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const job = {job_id: 'job-1', prompt: 'draw once', expected_model: 'Create image', mode: 'create'};
  const h = harness({tabUrlRedacted: true, inspection: {fresh: false, model: ''}, next: job});
  Object.assign(h.storage, {config});

  h.fireAlarm();
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

  assert.equal(h.requests[0].body.tab_ready, false);
  assert.equal(h.requests.filter(call => call.url.endsWith('/next')).length, 1);
  assert.deepEqual(h.tabMessages.map(call => call.message.type), ['image-inspect', 'image-prepare', 'image-job']);
});

test('a URL-redacted tab without a responding content script is not claimed', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const h = harness({tabUrlRedacted: true, inspectError: 'Receiving end does not exist', next: {job_id: 'job-1'}});
  Object.assign(h.storage, {config});

  h.fireAlarm();
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['heartbeat']);
  assert.equal(h.requests[0].body.tab_ready, false);
  assert.deepEqual(h.tabMessages.map(call => call.message.type), ['image-inspect']);
  assert.equal(h.storage.active, undefined);
  assert.equal(h.storage.connection.state, 'needs_tab');
});

test('a claimed job prepares the paired tab before dispatch and heartbeats readiness', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const job = {job_id: 'job-1', prompt: 'draw once', expected_model: 'Create image', mode: 'create'};
  const h = harness({inspection: {fresh: false, model: ''}, next: job});
  Object.assign(h.storage, {config});

  h.fireAlarm();
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['heartbeat', 'next', 'heartbeat']);
  assert.equal(h.requests[0].body.tab_ready, false);
  assert.equal(h.requests[0].body.input_protocol, 0);
  assert.equal(h.requests[1].body.client_id, 'saved-client');
  assert.equal(h.requests[2].body.tab_ready, true);
  assert.equal(h.requests[2].body.input_protocol, 2);
  assert.deepEqual(h.tabMessages.map(call => call.message.type), ['image-inspect', 'image-prepare', 'image-job']);
  assert.equal(JSON.stringify(h.tabMessages[1].message), JSON.stringify({type: 'image-prepare', job}));
  assert.equal(JSON.stringify(h.tabMessages[2].message), JSON.stringify({type: 'image-job', job}));
  assert.equal(h.storage.active.jobId, 'job-1');
});

test('edit job delivers three ordered images once to the paired tab and keeps bytes out of storage and status', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const job = imageJob([referenceImage(1, 'source'), referenceImage(2, 'reference'), referenceImage(3, 'reference')]);
  const h = harness({inspection: {fresh: false, model: ''}, next: job});
  Object.assign(h.storage, {config});

  h.fireAlarm();
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

  const prepared = h.tabMessages.find(call => call.message.type === 'image-prepare');
  const dispatched = h.tabMessages.filter(call => call.message.type === 'image-job');
  assert.equal(prepared.id, config.tabId);
  assert.deepEqual(JSON.parse(JSON.stringify(prepared.message.job)), metadataOnly(job));
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].id, config.tabId);
  assert.deepEqual(JSON.parse(JSON.stringify(dispatched[0].message.job)), job);
  assert.deepEqual(dispatched[0].message.job.images.map(image => image.order), [1, 2, 3]);
  assert.deepEqual(dispatched[0].message.job.images.map(image => image.role), ['source', 'reference', 'reference']);
  assert.deepEqual(JSON.parse(JSON.stringify(h.storage.active.job)), metadataOnly(job));
  assert.equal(JSON.stringify(h.storage.active).includes('data_base64'), false);
  assert.equal(JSON.stringify(h.storage.active).includes('/private/'), false);
  assert.equal(JSON.stringify(h.requests.map(call => call.body)).includes(job.images[0].data_base64), false);

  h.storage.lastJob = {...job, images: job.images};
  const status = await send(h, {type: 'get-status', refresh: false});
  assert.equal(JSON.stringify(status.active), JSON.stringify({jobId: 'job-1'}));
  assert.equal(JSON.stringify(status).includes(job.images[0].data_base64), false);
  assert.equal(JSON.stringify(status).includes('/private/'), false);
  assert.equal(status.lastJob.images.length, 3);
  assert.equal(status.lastJob.images[0].data_base64, undefined);
  assert.equal(status.lastJob.prompt, undefined);
});

test('collect-only recovery dispatches metadata to the paired tab without preparing or submitting', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const recoveryChatPath = '/c/123e4567-e89b-12d3-a456-426614174000';
  const job = metadataOnly({...imageJob([referenceImage(1, 'source'), referenceImage(2, 'reference')]),
    collect_only: true, preserve_chat: true, recovery_chat_path: recoveryChatPath, output_binding_revision: 2});
  const h = harness({inspection: {fresh: false, model: '', input_protocol: 4, idle: false}, next: job});
  Object.assign(h.storage, {config});

  h.fireAlarm();
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['heartbeat', 'next']);
  assert.deepEqual(h.tabMessages.map(call => call.message.type), ['image-inspect', 'image-collect']);
  const dispatched = h.tabMessages[1];
  assert.equal(dispatched.id, config.tabId);
  assert.deepEqual(JSON.parse(JSON.stringify(dispatched.message.job)), job);
  assert.equal(dispatched.message.job.collect_only, true);
  assert.equal(dispatched.message.job.preserve_chat, true);
  assert.equal(dispatched.message.job.recovery_chat_path, recoveryChatPath);
  assert.equal(dispatched.message.job.output_binding_revision, 2);
  assert.equal(JSON.stringify(h.storage.active.job).includes('data_base64'), false);
  assert.equal(h.tabMessages.some(call => ['image-prepare', 'image-job'].includes(call.message.type)), false);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-delete'), false);
});

test('unsupported output-binding revisions are rejected before content submission or deletion', async t => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const recoveryChatPath = '/c/123e4567-e89b-12d3-a456-426614174000';
  const recoveryJob = metadataOnly({...imageJob([referenceImage(1, 'source'), referenceImage(2, 'reference')]),
    collect_only: true, preserve_chat: true, recovery_chat_path: recoveryChatPath, output_binding_revision: 1});
  const normalJob = {job_id: 'job-1', mode: 'create', prompt: 'draw once', expected_model: 'Create image',
    output_binding_revision: 2};

  for (const [name, job] of [['wrong recovery revision', recoveryJob], ['revision flag on normal job', normalJob]])
    await t.test(name, async () => {
      const h = harness({inspection: {fresh: true, model: 'Create image', input_protocol: 4, idle: true}, next: job});
      Object.assign(h.storage, {config});
      h.fireAlarm();
      for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

      assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['heartbeat', 'next', 'result']);
      assert.match(h.requests.at(-1).body.error, /Unsupported output prompt binding revision/);
      assert.equal(h.tabMessages.some(call => ['image-prepare', 'image-job', 'image-collect', 'image-delete']
        .includes(call.message.type)), false);
      assert.equal(h.requests.some(call => call.url.endsWith('/cleanup')), false);
      assert.equal(h.storage.active, undefined);
    });
});

test('protocol-1 content refuses preflight without sending input bytes to content', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const job = {...imageJob([referenceImage(1, 'source'), referenceImage(2, 'reference')]), preflight_only: true};
  const h = harness({
    inspection: {fresh: false, model: '', input_protocol: 1, idle: false},
    preparation: {fresh: true, model: 'Create image', input_protocol: 1, idle: true},
    next: job
  });
  Object.assign(h.storage, {config});

  h.fireAlarm();
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

  const heartbeats = h.requests.filter(call => call.url.endsWith('/heartbeat'));
  const result = h.requests.find(call => call.url.endsWith('/result'));
  assert.deepEqual(heartbeats.map(call => call.body.input_protocol), [1, 1]);
  assert.deepEqual(h.tabMessages.map(call => call.message.type), ['image-inspect', 'image-prepare']);
  assert.deepEqual(JSON.parse(JSON.stringify(h.tabMessages[1].message.job)), metadataOnly(job));
  assert.equal(JSON.stringify(h.tabMessages).includes(job.images[0].data_base64), false);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-job'), false);
  assert.ok(result);
  assert.match(result.body.error, /no-Send preflight support/);
});

test('preflight preserves its flag and routes only an unsent readiness receipt', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const job = {...imageJob([referenceImage(1, 'source'), referenceImage(2, 'reference')]), preflight_only: true};
  const receipt = {
    ...metadataOnly(job), state: 'complete', preflight_ready: true, submitted: false,
    generated: false, cleanup_status: 'not_requested', draft_note: 'Owned uploads remain unsent.'
  };
  const h = harness({
    inspection: {fresh: false, model: '', input_protocol: 2, idle: false},
    preparation: {fresh: true, model: 'Create image', input_protocol: 2, idle: true},
    next: job,
    responses: {result: receipt}
  });
  Object.assign(h.storage, {config});

  h.fireAlarm();
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

  const prepared = h.tabMessages.find(call => call.message.type === 'image-prepare');
  const dispatched = h.tabMessages.find(call => call.message.type === 'image-job');
  assert.ok(prepared, JSON.stringify({requests: h.requests, tabMessages: h.tabMessages, active: h.storage.active}));
  assert.equal(prepared.message.job.preflight_only, true);
  assert.equal(dispatched.message.job.preflight_only, true);
  assert.equal(h.storage.active.job.preflight_only, true);
  assert.equal(JSON.stringify(h.storage.active).includes('data_base64'), false);

  const wrongTab = await send(h, {type: 'image-result', jobId: job.job_id, preflightReady: true},
    {tab: {id: 8}, url: 'https://chatgpt.com/'});
  assert.ok(wrongTab.error);
  assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
  for (const invalidReceipt of [
    {preflightReady: true, imageBase64: 'eA=='},
    {preflightReady: true, chatPath: '/c/123e4567-e89b-12d3-a456-426614174000'},
  ]) {
    const rejected = await send(h, {type: 'image-result', jobId: job.job_id, ...invalidReceipt},
      {tab: {id: 7}, url: 'https://chatgpt.com/'});
    assert.match(rejected.error, /Preflight cannot accept generated media or cleanup/);
    assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
  }

  const accepted = await send(h, {type: 'image-result', jobId: job.job_id, preflightReady: true},
    {tab: {id: 7}, url: 'https://chatgpt.com/'});
  assert.equal(accepted.ok, true);
  const resultRequest = h.requests.find(call => call.url.endsWith('/result'));
  assert.deepEqual(resultRequest.body, {client_id: 'saved-client', job_id: job.job_id, preflight_ready: true});
  assert.equal(h.requests.some(call => call.url.endsWith('/cleanup')), false);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-delete'), false);

  const status = await send(h, {type: 'get-status', refresh: false});
  assert.equal(status.connection.state, 'preflight_complete');
  assert.equal(status.lastJob.preflight_ready, true);
  assert.equal(status.lastJob.submitted, false);
  assert.equal(status.lastJob.generated, false);
  assert.equal(status.lastJob.cleanup_status, 'not_requested');
  assert.equal(status.lastJob.images[0].data_base64, undefined);
  assert.equal(JSON.stringify(status).includes('data_base64'), false);
});

test('cleared preflight requires protocol 3 and a matching native cleanup receipt', async t => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const job = {...imageJob([referenceImage(1, 'source'), referenceImage(2, 'reference')]),
    preflight_only: true, clear_preflight_uploads: true};
  const settle = async h => {
    h.fireAlarm();
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
  };
  const activate = async (activeJob, response) => {
    const h = harness({inspection: {fresh: true, model: 'Create image', input_protocol: 3, idle: true},
      next: activeJob, responses: response ? {result: response} : {}});
    Object.assign(h.storage, {config});
    await settle(h);
    return h;
  };

  await t.test('protocol 2 rejects opt-in cleanup before content dispatch', async () => {
    const h = harness({inspection: {fresh: true, model: 'Create image', input_protocol: 2, idle: true}, next: job});
    Object.assign(h.storage, {config});
    await settle(h);

    const result = h.requests.find(call => call.url.endsWith('/result'));
    assert.match(result.body.error, /Protocol 3 is required/);
    assert.deepEqual(h.tabMessages.map(call => call.message.type), ['image-inspect']);
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-job' || call.message.type === 'image-prepare'), false);
    assert.equal(JSON.stringify(h.tabMessages).includes(job.images[0].data_base64), false);
  });

  await t.test('missing opt-in clearing receipt is rejected without a server result', async () => {
    const h = await activate(job);
    assert.equal(h.storage.active.job.clear_preflight_uploads, true);
    const rejected = await send(h, {type: 'image-result', jobId: job.job_id, preflightReady: true},
      {tab: {id: 7}, url: 'https://chatgpt.com/'});
    assert.match(rejected.error, /Verified preflight upload clearing receipt is required/);
    assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
    assert.equal(h.storage.active.job.clear_preflight_uploads, true);
  });

  await t.test('unsolicited clearing receipt is rejected for a default preflight', async () => {
    const defaultJob = {...imageJob([referenceImage(1, 'source')]), preflight_only: true};
    const h = await activate(defaultJob);
    const rejected = await send(h, {type: 'image-result', jobId: defaultJob.job_id,
      preflightReady: true, preflightUploadsCleared: true}, {tab: {id: 7}, url: 'https://chatgpt.com/'});
    assert.match(rejected.error, /Preflight upload clearing was not requested/);
    assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
  });

  await t.test('unsolicited clearing receipt is rejected for image generation', async () => {
    const generation = imageJob([referenceImage(1, 'source')]);
    const active = {jobId: generation.job_id, tabId: 7, job: metadataOnly(generation)};
    const h = harness({active});
    Object.assign(h.storage, {config, active});
    const rejected = await send(h, {type: 'image-result', jobId: generation.job_id,
      imageBase64: 'eA==', preflightUploadsCleared: true}, {tab: {id: 7}, url: 'https://chatgpt.com/'});
    assert.match(rejected.error, /Preflight upload clearing was not requested/);
    assert.equal(h.requests.length, 0);
  });

  await t.test('matching cleared receipt is mirrored into the server result and status', async () => {
    const receipt = {job_id: job.job_id, state: 'complete', preflight_ready: true,
      preflight_uploads_cleared: true, submitted: false, generated: false, cleanup_status: 'not_requested'};
    const h = await activate(job, receipt);
    const dispatched = h.tabMessages.find(call => call.message.type === 'image-job');
    assert.equal(dispatched.message.job.clear_preflight_uploads, true);
    assert.equal(JSON.stringify(h.storage.active).includes('data_base64'), false);
    const accepted = await send(h, {type: 'image-result', jobId: job.job_id,
      preflightReady: true, preflightUploadsCleared: true}, {tab: {id: 7}, url: 'https://chatgpt.com/'});
    assert.equal(accepted.ok, true);
    const result = h.requests.find(call => call.url.endsWith('/result'));
    assert.deepEqual(result.body, {client_id: 'saved-client', job_id: job.job_id,
      preflight_ready: true, preflight_uploads_cleared: true});
    assert.equal(h.requests.some(call => call.url.endsWith('/cleanup')), false);
    const status = await send(h, {type: 'get-status', refresh: false});
    assert.equal(status.lastJob.preflight_uploads_cleared, true);
  });
});

test('protocols 0 through 3 preserve ordinary create-job dispatch', async t => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  for (const protocol of [0, 1, 2, 3]) await t.test(`protocol ${protocol}`, async () => {
    const job = {job_id: 'job-1', mode: 'create', prompt: 'draw once', expected_model: 'Create image'};
    const h = harness({inspection: {fresh: true, model: 'Create image', input_protocol: protocol, idle: true}, next: job});
    Object.assign(h.storage, {config});

    h.fireAlarm();
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(h.requests.find(call => call.url.endsWith('/heartbeat')).body.input_protocol, protocol);
    assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
    assert.deepEqual(h.tabMessages.map(call => call.message.type), ['image-inspect', 'image-job']);
    assert.deepEqual(JSON.parse(JSON.stringify(h.tabMessages[1].message)), {type: 'image-job', job});
    assert.equal(h.tabMessages.filter(call => call.message.type === 'image-job').length, 1);
  });
});

test('protocol 3 still dispatches an ordinary image job with its required bytes', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const job = imageJob([referenceImage(1, 'source')]);
  const h = harness({inspection: {fresh: true, model: 'Create image', input_protocol: 3, idle: true}, next: job});
  Object.assign(h.storage, {config});

  h.fireAlarm();
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

  assert.equal(h.requests.find(call => call.url.endsWith('/heartbeat')).body.input_protocol, 3);
  assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
  assert.deepEqual(h.tabMessages.map(call => call.message.type), ['image-inspect', 'image-job']);
  assert.deepEqual(JSON.parse(JSON.stringify(h.tabMessages[1].message.job)), job);
  assert.equal(h.tabMessages.filter(call => call.message.type === 'image-job').length, 1);
  assert.equal(JSON.stringify(h.storage.active).includes('data_base64'), false);
});

test('protocol-4 heartbeat dispatches inspected cleanup resume metadata without a second upload', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const job = metadataOnly(cleanupOnlyPreflight([referenceImage(1, 'source'), referenceImage(2, 'reference')]));
  job.preflight_cleanup_resumed = true;
  for (const image of job.images) image.name = image.name.replace('.png', '(1).png');
  const h = harness({inspection: {fresh: true, model: 'Create image', input_protocol: 4, idle: true}, next: job});
  Object.assign(h.storage, {config});

  h.fireAlarm();
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

  const heartbeat = h.requests.find(call => call.url.endsWith('/heartbeat'));
  assert.equal(heartbeat.body.input_protocol, 4);
  assert.equal(heartbeat.body.tab_ready, true);
  assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['heartbeat', 'next']);
  assert.deepEqual(h.tabMessages.map(call => call.message.type), ['image-inspect', 'image-job']);
  const dispatched = h.tabMessages.filter(call => call.message.type === 'image-job');
  assert.equal(dispatched.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(dispatched[0].message.job)), job);
  assert.equal(h.storage.active.job.preflight_only, true);
  assert.equal(h.storage.active.job.clear_preflight_uploads, true);
  assert.equal(h.storage.active.job.preflight_cleanup_only, true);
  assert.equal(h.storage.active.job.preflight_cleanup_resumed, true);
  assert.deepEqual(JSON.parse(JSON.stringify(h.storage.active.job)), job);
  for (const value of [h.storage.active, h.tabMessages, h.requests]) {
    assert.equal(JSON.stringify(value).includes('data_base64'), false);
    assert.equal(JSON.stringify(value).includes('/private/'), false);
  }
});

test('protocol 3 refuses cleanup-only preflight before content dispatch', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const job = metadataOnly(cleanupOnlyPreflight([referenceImage(1, 'source')]));
  const h = harness({inspection: {fresh: true, model: 'Create image', input_protocol: 3, idle: true}, next: job});
  Object.assign(h.storage, {config});

  h.fireAlarm();
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

  assert.equal(h.requests.find(call => call.url.endsWith('/heartbeat')).body.input_protocol, 3);
  const result = h.requests.find(call => call.url.endsWith('/result'));
  assert.match(result.body.error, /Protocol 4 is required/);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-prepare' || call.message.type === 'image-job'), false);
  assert.equal(h.storage.active, undefined);
});

test('cleanup-only preflight rejects malformed flags, empty images, and byte reuploads', async t => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const fullJob = cleanupOnlyPreflight([referenceImage(1, 'source')]);
  const cases = [
    ['without preflight_only', metadataOnly({...fullJob, preflight_only: false})],
    ['non-boolean preflight_only', metadataOnly({...fullJob, preflight_only: 'true'})],
    ['without clear_preflight_uploads', metadataOnly({...fullJob, clear_preflight_uploads: false})],
    ['non-boolean clear_preflight_uploads', metadataOnly({...fullJob, clear_preflight_uploads: 'true'})],
    ['non-boolean cleanup flag', {...metadataOnly(fullJob), preflight_cleanup_only: 'true'}],
    ['non-boolean resume flag', {...metadataOnly(fullJob), preflight_cleanup_resumed: 'true'}],
    ['resume without cleanup-only', {...metadataOnly(fullJob), preflight_cleanup_only: false, preflight_cleanup_resumed: true}],
    ['empty images', metadataOnly(cleanupOnlyPreflight([]))],
    ['image bytes reuploaded for cleanup-only', fullJob],
    ['ordinary upload without valid bytes', metadataOnly(imageJob([referenceImage(1, 'source')]))]
  ];

  for (const [name, job] of cases) await t.test(name, async () => {
    const h = harness({next: job});
    Object.assign(h.storage, {config});

    h.fireAlarm();
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

    const result = h.requests.find(call => call.url.endsWith('/result'));
    assert.ok(result?.body.error, JSON.stringify(h.requests));
    assert.equal(h.storage.active, undefined);
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-prepare' || call.message.type === 'image-job'), false);
  });
});

test('cleanup-only preflight accepts only a matching, typed upload-clear receipt', async t => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const job = metadataOnly(cleanupOnlyPreflight([referenceImage(1, 'source')]));
  const activate = async () => {
    const h = harness({inspection: {fresh: true, model: 'Create image', input_protocol: 4, idle: true}, next: job,
      responses: {result: {job_id: job.job_id, state: 'complete', preflight_ready: true,
        preflight_uploads_cleared: true, submitted: false, generated: false, cleanup_status: 'not_requested'}}});
    Object.assign(h.storage, {config});
    h.fireAlarm();
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.storage.active.job.preflight_cleanup_only, true);
    return h;
  };

  await t.test('wrong tab cannot submit the clear receipt', async () => {
    const h = await activate();
    const response = await send(h, {type: 'image-result', jobId: job.job_id,
      preflightReady: true, preflightUploadsCleared: true}, {tab: {id: 8}, url: 'https://chatgpt.com/'});
    assert.match(response.error, /Result is not from the paired job\/tab/);
    assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
    assert.equal(h.storage.active.job.preflight_cleanup_only, true);
  });

  await t.test('clear receipt without readiness is rejected', async () => {
    const h = await activate();
    const response = await send(h, {type: 'image-result', jobId: job.job_id,
      preflightReady: false, preflightUploadsCleared: true}, {tab: {id: 7}, url: 'https://chatgpt.com/'});
    assert.match(response.error, /Preflight cannot accept generated media or cleanup/);
    assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
    assert.equal(h.storage.active.job.preflight_cleanup_only, true);
  });

  for (const [name, receipt, pattern] of [
    ['missing', undefined, /Verified preflight upload clearing receipt is required/],
    ['false', false, /Verified preflight upload clearing receipt is required/],
    ['non-boolean', 'true', /Invalid preflight clearing receipt/]
  ]) await t.test(`${name} receipt is rejected without consuming the active job`, async () => {
    const h = await activate();
    const message = {type: 'image-result', jobId: job.job_id, preflightReady: true};
    if (receipt !== undefined) message.preflightUploadsCleared = receipt;
    const response = await send(h, message, {tab: {id: 7}, url: 'https://chatgpt.com/'});
    assert.match(response.error, pattern);
    assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
    assert.equal(h.storage.active.job.preflight_cleanup_only, true);
  });

  await t.test('confirmed receipt is sent to the server without generated media', async () => {
    const h = await activate();
    const response = await send(h, {type: 'image-result', jobId: job.job_id,
      preflightReady: true, preflightUploadsCleared: true}, {tab: {id: 7}, url: 'https://chatgpt.com/'});
    assert.equal(response.ok, true);
    const result = h.requests.find(call => call.url.endsWith('/result'));
    assert.deepEqual(result.body, {client_id: config.clientId, job_id: job.job_id,
      preflight_ready: true, preflight_uploads_cleared: true});
    assert.equal(h.requests.some(call => call.url.endsWith('/cleanup')), false);
    assert.equal(h.storage.active, undefined);
    assert.equal(h.storage.lastJob.preflight_uploads_cleared, true);
    assert.equal(JSON.stringify(result.body).includes('image_base64'), false);
  });
});

test('interrupted preflight is never replayed after worker restart', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const job = {...imageJob([referenceImage(1, 'reference')]), preflight_only: true};
  const active = {jobId: job.job_id, tabId: config.tabId, job: metadataOnly(job)};
  const h = harness({active, state: {state: 'interrupted', error: 'Server restarted'}});
  Object.assign(h.storage, {config, active});

  h.fireAlarm();
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['heartbeat', 'state']);
  assert.equal(h.storage.active, undefined);
  assert.equal(h.storage.lastJob.state, 'interrupted');
  assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-prepare'), false);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-job'), false);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-delete'), false);
});

test('failed-upload cleanup keeps the original failed receipt and reports an empty draft', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const job = metadataOnly(cleanupOnlyPreflight([referenceImage(1, 'reference')]));
  job.mode = 'create';
  const receipt = {job_id: job.job_id, state: 'failed', uploads_cleared: true,
    submitted: false, generated: false, cleanup_status: 'not_requested'};
  const h = harness({inspection: {fresh: true, model: 'Create image', input_protocol: 4, idle: true},
    next: job, responses: {result: receipt}});
  Object.assign(h.storage, {config});
  h.fireAlarm();
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
  const result = await send(h, {type: 'image-result', jobId: job.job_id,
    preflightReady: true, preflightUploadsCleared: true}, {tab: {id: 7}, url: 'https://chatgpt.com/'});
  assert.equal(result.ok, true);
  assert.deepEqual(h.storage.lastJob, receipt);
  assert.equal(h.storage.active, undefined);
  assert.match(h.storage.connection.detail, /แท็บว่าง.*ไม่ได้เจนภาพ/);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-delete'), false);
});

test('create mode accepts three uniquely named reference-only images without a source role', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const job = {...imageJob([referenceImage(1, 'reference'), referenceImage(2, 'reference'), referenceImage(3, 'reference')]), mode: 'create'};
  for (const image of job.images) image.name = image.name.replace('.png', '-0123456789abcdef0123456789abcdef.png');
  const h = harness({next: job});
  Object.assign(h.storage, {config});

  h.fireAlarm();
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

  const dispatched = h.tabMessages.filter(call => call.message.type === 'image-job');
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].id, config.tabId);
  assert.equal(JSON.stringify(dispatched[0].message.job), JSON.stringify(job));
});

test('malformed edit image payloads fail before content dispatch', async t => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const cases = [
    ['nonsequential order', images => { images[1].order = 3; }],
    ['invalid role', images => { images[1].role = 'background'; }],
    ['unsafe local filename', images => { images[0].name = '../../source.png'; }],
    ['duplicate alias is cleanup-only', images => { images[0].name = 'input-001(1).png'; }],
    ['edit without source image', images => { images.forEach(image => { image.role = 'reference'; }); }]
  ];
  for (const [name, mutate] of cases) await t.test(name, async () => {
    const images = [referenceImage(1, 'source'), referenceImage(2, 'reference')];
    mutate(images);
    const h = harness({next: imageJob(images)});
    Object.assign(h.storage, {config});

    h.fireAlarm();
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(h.tabMessages.some(call => ['image-prepare', 'image-job'].includes(call.message.type)), false);
    assert.equal(h.storage.active, undefined);
    assert.equal(h.requests.filter(call => call.url.endsWith('/result')).length, 1);
  });
});

test('total image payload above 8 MiB is rejected without dispatch', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const images = [referenceImage(1, 'source', Buffer.alloc(4 * 1024 * 1024)),
    referenceImage(2, 'reference', Buffer.alloc(4 * 1024 * 1024 + 1))];
  const h = harness({next: imageJob(images)});
  Object.assign(h.storage, {config});

  h.fireAlarm();
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

  assert.equal(h.tabMessages.some(call => ['image-prepare', 'image-job'].includes(call.message.type)), false);
  assert.equal(h.storage.active, undefined);
  assert.equal(h.requests.filter(call => call.url.endsWith('/result')).length, 1);
});

test('a payload-bearing active edit is never replayed after worker restart and rejects another tab result', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const job = metadataOnly(imageJob([referenceImage(1, 'source'), referenceImage(2, 'reference')]));
  const active = {jobId: job.job_id, tabId: config.tabId, job};
  const h = harness({active, config, state: {state: 'claimed', expected_model: 'Create image'}, next: {}});
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

  const wrongTab = await send(h, {type: 'image-result', jobId: job.job_id, imageBase64: 'result'},
    {tab: {id: 8}, url: 'https://chatgpt.com/c/123e4567-e89b-12d3-a456-426614174000'});
  assert.ok(wrongTab.error);
  assert.equal(h.requests.some(call => call.url.endsWith('/result')), false);
  assert.equal(h.requests.some(call => call.url.endsWith('/next')), false);
  assert.equal(h.tabMessages.some(call => ['image-prepare', 'image-job'].includes(call.message.type)), false);
});

test('a not-ready paired tab is not prepared when there is no queued job', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const h = harness({inspection: {fresh: false, model: ''}, next: {}});
  Object.assign(h.storage, {config});

  h.fireAlarm();
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['heartbeat', 'next']);
  assert.equal(h.requests[0].body.tab_ready, false);
  assert.deepEqual(h.tabMessages.map(call => call.message.type), ['image-inspect']);
  assert.equal(h.storage.active, undefined);
});

test('preparation failure fails the claimed job as not submitted and does not replay it', async () => {
  const config = {token: 'synthetic-token', clientId: 'saved-client', tabId: 7, account: 'second'};
  const job = {job_id: 'job-1', prompt: 'draw once', expected_model: 'Create image'};
  const h = harness({inspection: {fresh: false, model: ''}, next: job, prepareError: 'Composer unavailable'});
  Object.assign(h.storage, {config});

  h.fireAlarm();
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));

  const result = h.requests.find(call => call.url.endsWith('/result'));
  assert.ok(result);
  assert.equal(result.body.job_id, 'job-1');
  assert.match(result.body.error, /Not submitted/);
  assert.equal(h.requests.filter(call => call.url.endsWith('/next')).length, 1);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-job'), false);
  assert.equal(h.storage.active, undefined);
  assert.ok(h.storage.lastJob);
});

test('get-status is sanitized and triggers a reconnect poll', async () => {
  const config = {token: 'synthetic-secret', clientId: 'private-client-id', tabId: 7, account: 'second'};
  const h = harness();
  Object.assign(h.storage, {config});
  const status = await send(h, {type: 'get-status'});

  const serialized = JSON.stringify(status);
  assert.ok(status);
  assert.equal(serialized.includes('synthetic-secret'), false);
  assert.equal(serialized.includes('private-client-id'), false);
  assert.match(serialized, /chrome_login/);
  assert.match(serialized, /7/);
  assert.equal(h.requests.some(call => call.url.endsWith('/heartbeat')), true);
});

test('cached get-status skips polling for popup storage-change updates', async () => {
  const config = {token: 'synthetic-secret', clientId: 'private-client-id', tabId: 7, account: 'second'};
  const h = harness();
  Object.assign(h.storage, {config, connection: {state: 'offline'}});
  const status = await send(h, {type: 'get-status', refresh: false});

  assert.equal(status.connection.state, 'offline');
  assert.equal(h.requests.length, 0);
  assert.equal(JSON.stringify(status).includes('synthetic-secret'), false);
});

test('401 marks pairing required while transient outage is offline without deleting config', async t => {
  for (const [name, options, stateLabel] of [
    ['unauthorized', {httpError: 401}, 'needs_pairing'],
    ['offline', {failures: 1}, 'offline']
  ]) await t.test(name, async () => {
    const config = {token: 'synthetic-secret', clientId: 'saved-client', tabId: 7, account: 'second'};
    const h = harness(options);
    Object.assign(h.storage, {config});
    h.fireAlarm();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(h.storage.config, config);
    assert.match(JSON.stringify(h.storage.connection), new RegExp(stateLabel));
  });
});

test('offline status exposes only the loopback failure class', async () => {
  const config = {token: 'synthetic-secret', clientId: 'saved-client', tabId: 7, account: 'second'};
  const failure = new TypeError('Failed to fetch synthetic-secret request-body prompt-text');
  const h = harness({requestError: failure});
  Object.assign(h.storage, {config});
  h.fireAlarm();
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

  assert.equal(h.storage.connection.state, 'offline');
  assert.match(h.storage.connection.detail, /TypeError/);
  assert.doesNotMatch(h.storage.connection.detail, /synthetic-secret|request-body|prompt-text|Failed to fetch/);
});

test('offline status exposes the loopback HTTP status while 401 keeps its pairing guidance', async t => {
  for (const [status, state, detail] of [
    [503, 'offline', /HTTP 503/],
    [401, 'needs_pairing', /^รหัสในเครื่องเปลี่ยน ต้องจับคู่ใหม่หนึ่งครั้ง$/]
  ]) await t.test(String(status), async () => {
    const config = {token: 'synthetic-secret', clientId: 'saved-client', tabId: 7, account: 'second'};
    const h = harness({httpError: status});
    Object.assign(h.storage, {config});
    h.fireAlarm();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(h.storage.connection.state, state);
    assert.match(h.storage.connection.detail, detail);
    assert.doesNotMatch(h.storage.connection.detail, /synthetic-secret/);
  });
});

test('pair refuses to replace an active job without contacting the bridge', async () => {
  const active = {jobId: 'job-1', tabId: 7};
  const h = harness({active});
  const result = await send(h, pairing());
  assert.ok(result.error);
  assert.equal(h.requests.length, 0);
  assert.equal(h.storage.active, active);
  assert.equal(h.storage.config, undefined);
  assert.deepEqual(h.alarms, []);
});

test('normal saved results ignore automatic-delete confirmation and reject duplicate receipts', async () => {
  const active = {jobId: 'job-1', tabId: 7};
  const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
  const h = harness({active, autoDeleteConfirmation: true, responses: {
    result: {state: 'complete', cleanup_status: 'not_requested', cleanup_confirmation: 'requested'}
  }});
  Object.assign(h.storage, {active, config});
  const {message, sender} = pairedImageResult();
  assert.equal((await send(h, message, sender)).ok, true);
  assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['result']);
  assert.equal(h.requests[0].body.cleanup_pending, false);
  assert.deepEqual(h.tabMessages.map(call => call.message.type), ['image-prepare']);
  assert.equal(h.storage.lastJob.cleanup_status, 'not_requested');
  assert.equal(h.storage.active, undefined);
  assert.ok((await send(h, message, sender)).error);
  assert.equal(h.tabMessages.length, 1);
});

test('image-delete-prompt requires the currently finishing paired job', async t => {
  const active = {jobId: 'job-1', tabId: 7};
  const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
  const prompt = {type: 'image-delete-prompt', jobId: 'job-1'};
  const sender = {tab: {id: 7}, url: 'https://chatgpt.com/c/123e4567-e89b-12d3-a456-426614174000'};

  await t.test('rejects before image-result has entered finishing', async () => {
    const h = harness({active});
    Object.assign(h.storage, {active, config});
    const response = await send(h, prompt, sender);
    assert.ok(response.error);
    assert.equal(h.requests.length, 0);
  });

  await t.test('rejects a different job or tab while finishing', async () => {
    const h = harness({active, holdPath: '/result', responses: {result: {state: 'complete'}}});
    Object.assign(h.storage, {active, config});
    const {message: resultMessage, sender: resultSender} = pairedImageResult();
    let completeResult;
    const completion = new Promise(resolve => h.receive(resultMessage, resultSender, value => { completeResult = value; resolve(value); }));
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

    const wrongJob = await send(h, {...prompt, jobId: 'job-2'}, sender);
    const wrongTab = await send(h, prompt, {...sender, tab: {id: 8}});
    assert.ok(wrongJob.error);
    assert.ok(wrongTab.error);
    assert.equal(h.requests.filter(call => call.url.endsWith('/cleanup')).length, 0);

    h.releaseNetwork();
    await completion;
    assert.equal(completeResult.ok, true);
  });
});

test('image-delete-confirmation forwards only for the currently finishing paired job', async t => {
  const active = {jobId: 'job-1', tabId: 7};
  const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
  const confirmation = {type: 'image-delete-confirmation', jobId: 'job-1'};
  const sender = {tab: {id: 7}, url: 'https://chatgpt.com/c/123e4567-e89b-12d3-a456-426614174000'};

  await t.test('rejects when unpaired or outside finishing', async () => {
    const unpaired = harness();
    assert.ok((await send(unpaired, confirmation, sender)).error);
    assert.equal(unpaired.requests.length, 0);

    const idle = harness({active});
    Object.assign(idle.storage, {active, config});
    assert.ok((await send(idle, confirmation, sender)).error);
    assert.equal(idle.requests.length, 0);
  });

  for (const [name, message, source] of [
    ['wrong job', {...confirmation, jobId: 'job-2'}, sender],
    ['wrong tab', confirmation, {...sender, tab: {id: 8}}],
    ['wrong origin', confirmation, {...sender, url: 'https://example.com/'}]
  ]) await t.test(`rejects ${name} while finishing`, async () => {
    const h = harness({active, holdPath: '/result', responses: {result: {state: 'complete'}}});
    Object.assign(h.storage, {active, config});
    const {message: resultMessage, sender: resultSender} = pairedImageResult();
    const completion = new Promise(resolve => h.receive(resultMessage, resultSender, resolve));
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

    assert.ok((await send(h, message, source)).error);
    assert.equal(h.requests.some(call => call.url.endsWith('/cleanup-confirmation')), false);
    h.releaseNetwork();
    await completion;
  });

  await t.test('forwards and returns false or true unchanged without owning UI completion', async () => {
    for (const confirmed of [false, true]) {
      const result = {confirmed};
      const h = harness({active, holdPath: '/result', responses: {
        result: {state: 'complete'}, 'cleanup-confirmation': result
      }});
      Object.assign(h.storage, {active, config});
      const {message: resultMessage, sender: resultSender} = pairedImageResult();
      const completion = new Promise(resolve => h.receive(resultMessage, resultSender, resolve));
      for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

      assert.deepEqual(await send(h, confirmation, sender), result);
      const forwarded = h.requests.find(call => call.url.endsWith('/cleanup-confirmation'));
      assert.deepEqual(forwarded.body, {client_id: 'client', job_id: 'job-1'});
      assert.equal(h.requests.filter(call => call.url.endsWith('/cleanup-confirmation')).length, 1);
      assert.equal(h.tabMessages.some(call => call.message.type === 'image-delete'), false);
      h.releaseNetwork();
      await completion;
    }
  });

  await t.test('does not retry a failed confirmation request', async () => {
    const h = harness({active, holdPath: '/result', failPaths: ['/cleanup-confirmation'],
      responses: {result: {state: 'complete'}}});
    Object.assign(h.storage, {active, config});
    const {message: resultMessage, sender: resultSender} = pairedImageResult();
    const completion = new Promise(resolve => h.receive(resultMessage, resultSender, resolve));
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

    assert.match((await send(h, confirmation, sender)).error, /offline/);
    assert.equal(h.requests.filter(call => call.url.endsWith('/cleanup-confirmation')).length, 1);
    h.releaseNetwork();
    await completion;
    assert.equal(h.requests.filter(call => call.url.endsWith('/cleanup-confirmation')).length, 1);
  });
});

test('image-result never requests deletion for failed or legacy results', async t => {
  const active = {jobId: 'job-1', tabId: 7};
  const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
  for (const [name, options, resultBody, expectedCleanupPending] of [
    ['failed save', {}, {state: 'failed'}, false],
    ['content error', {}, {state: 'failed'}, undefined],
    ['legacy result without chat path', {message: {chatPath: undefined}}, {state: 'complete'}, false],
    ['invalid chat path', {message: {chatPath: '/'}}, {state: 'complete'}, false]
  ]) await t.test(name, async () => {
    const h = harness({active, responses: {result: resultBody}});
    Object.assign(h.storage, {active, config});
    const overrides = name === 'content error' ? {error: 'Image download failed'} : options.message;
    const {message: validMessage, sender: validSender} = pairedImageResult(overrides);
    const sender = validSender;

    const response = await send(h, validMessage, sender);

    assert.equal(response.ok, true);
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-delete'), false);
    assert.equal(h.requests.some(call => call.url.endsWith('/cleanup')), false);
    assert.equal(h.requests[0].body.cleanup_pending, expectedCleanupPending);
  });
});

test('multiple generated outputs use images_base64 and never trigger chat cleanup', async () => {
  const active = {jobId: 'job-1', tabId: 7, job: {job_id: 'job-1'}};
  const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
  const h = harness({active, responses: {result: {state: 'complete'}}});
  Object.assign(h.storage, {active, config});
  const imagesBase64 = ['cG5nMQ==', 'cG5nMg=='];
  const {message, sender} = pairedImageResult({imagesBase64});

  const response = await send(h, message, sender);

  assert.equal(response.ok, true);
  assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['result']);
  assert.deepEqual(h.requests[0].body.images_base64, imagesBase64);
  assert.equal(h.requests[0].body.image_base64, undefined);
  assert.equal(h.requests[0].body.cleanup_pending, false);
  assert.equal(h.requests[0].body.chat_path, message.chatPath);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-delete'), false);
});

test('single-output recovery saves the image and preserves the existing chat', async () => {
  const recoveryChatPath = '/c/123e4567-e89b-12d3-a456-426614174000';
  const active = {jobId: 'job-1', tabId: 7, job: {job_id: 'job-1', collect_only: true,
    preserve_chat: true, recovery_chat_path: recoveryChatPath}};
  const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
  const h = harness({active, responses: {result: {state: 'complete'}}});
  Object.assign(h.storage, {active, config});
  const {message, sender} = pairedImageResult({chatPath: recoveryChatPath});

  const response = await send(h, message, sender);

  assert.equal(response.ok, true);
  assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['result']);
  assert.equal(h.requests[0].body.image_base64, message.imageBase64);
  assert.equal(h.requests[0].body.images_base64, undefined);
  assert.equal(h.requests[0].body.chat_path, recoveryChatPath);
  assert.equal(h.requests[0].body.cleanup_pending, false);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-delete'), false);
});

test('successful recovery forwards prompt binding metadata and never deletes the chat', async () => {
  const recoveryChatPath = '/c/123e4567-e89b-12d3-a456-426614174000';
  const active = {jobId: 'job-1', tabId: 7, job: {job_id: 'job-1', collect_only: true,
    preserve_chat: true, recovery_chat_path: recoveryChatPath}};
  const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
  const h = harness({active, responses: {result: {state: 'complete'}}});
  Object.assign(h.storage, {active, config});
  const promptBinding = {root_match: false, exact_matching_descendant_count: 1,
    expected_chars: 487, observed_chars: 502};
  const {message, sender} = pairedImageResult({chatPath: recoveryChatPath, promptBinding});

  const response = await send(h, message, sender);

  assert.equal(response.ok, true);
  assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['result']);
  assert.deepEqual(h.requests[0].body.prompt_binding, promptBinding);
  assert.equal(h.requests[0].body.cleanup_pending, false);
  assert.equal(h.requests.some(call => call.url.endsWith('/cleanup')), false);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-delete'), false);
});

test('failed recovery forwards prompt binding metadata and never deletes the chat', async () => {
  const recoveryChatPath = '/c/123e4567-e89b-12d3-a456-426614174000';
  const active = {jobId: 'job-1', tabId: 7, job: {job_id: 'job-1', collect_only: true,
    preserve_chat: true, recovery_chat_path: recoveryChatPath}};
  const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
  const h = harness({active, responses: {result: {state: 'failed'}}});
  Object.assign(h.storage, {active, config});
  const promptBinding = {root_match: false, exact_matching_descendant_count: 0,
    expected_chars: 487, observed_chars: 1284};
  const {message, sender} = pairedImageResult({chatPath: undefined, imageBase64: undefined,
    promptBinding, error: 'Existing submitted-job recovery failed. Prompt mismatch.'});

  const response = await send(h, message, sender);

  assert.equal(response.ok, true);
  assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['result']);
  assert.deepEqual(h.requests[0].body, {client_id: config.clientId, job_id: active.jobId,
    error: message.error, prompt_binding: promptBinding});
  assert.equal(h.requests.some(call => call.url.endsWith('/cleanup')), false);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-delete'), false);
});

test('preflight rejects multiple generated outputs without sending a result or cleanup request', async () => {
  const active = {jobId: 'job-1', tabId: 7, job: {job_id: 'job-1', preflight_only: true}};
  const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
  const h = harness({active});
  Object.assign(h.storage, {active, config});
  const {message, sender} = pairedImageResult({preflightReady: true, imageBase64: undefined,
    imagesBase64: ['cG5nMQ==', 'cG5nMg=='], chatPath: undefined});

  const response = await send(h, message, sender);

  assert.match(response.error, /Preflight cannot accept generated media or cleanup/);
  assert.equal(h.requests.length, 0);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-delete'), false);
  assert.equal(h.storage.active, active);
});

test('saved result preserves the exact SPA chat and prepares once without cleanup', async () => {
  for (const cleanup_status of ['not_requested', 'failed', 'preserved', 'deleted']) {
    const active = {jobId: 'job-1', tabId: 7};
    const h = harness({active, responses: {result: {state: 'complete', cleanup_status}}});
    Object.assign(h.storage, {active, config: {token: 'secret', clientId: 'client', tabId: 7}});
    const {message, sender} = pairedImageResult();
    sender.url = 'https://chatgpt.com/c/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    assert.equal((await send(h, message, sender)).ok, true);
    assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['result']);
    assert.equal(h.requests[0].body.cleanup_pending, false);
    assert.equal(h.requests[0].body.chat_path, message.chatPath);
    assert.deepEqual(h.tabMessages.map(call => call.message.type), ['image-prepare']);
    assert.equal(h.tabMessages[0].message.afterSavedJobId, active.jobId);
    assert.equal(h.storage.lastJob.cleanup_status, cleanup_status);
    assert.equal(h.storage.active, undefined);
  }
});

test('collect-existing requires the paired current tab and a claimed job', async t => {
  await t.test('routes only an authenticated claimed job to the paired tab', async () => {
    const active = {jobId: 'job-1', tabId: 7, job: {
      job_id: 'job-1', prompt: 'draw a cat', expected_model: 'Create image'
    }};
    const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
    const h = harness({active, state: {state: 'claimed', expected_model: 'Create image'}});
    Object.assign(h.storage, {active, config});

    const response = await send(h, {type: 'collect-existing', tabId: 7});

    assert.equal(response.ok, true);
    assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['state']);
    assert.equal(h.requests[0].body.client_id, 'client');
    assert.equal(h.tabMessages.length, 1);
    assert.equal(h.tabMessages[0].id, 7);
    assert.equal(h.tabMessages[0].message.type, 'image-collect');
    assert.equal(h.tabMessages[0].message.job.job_id, 'job-1');
    assert.equal(h.tabMessages[0].message.job.expected_model, 'Create image');
    assert.equal(h.tabMessages[0].message.job.prompt, 'draw a cat');
  });

  await t.test('rejects a different current tab before status or content access', async () => {
    const active = {jobId: 'job-1', tabId: 7};
    const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
    const h = harness({active});
    Object.assign(h.storage, {active, config});

    const response = await send(h, {type: 'collect-existing', tabId: 8});

    assert.ok(response.error);
    assert.equal(h.requests.length, 0);
    assert.equal(h.tabMessages.length, 0);
  });

  await t.test('rejects terminal jobs without content access', async () => {
    const active = {jobId: 'job-1', tabId: 7};
    const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
    const h = harness({active, state: {state: 'complete', expected_model: 'Create image'}});
    Object.assign(h.storage, {active, config});

    const response = await send(h, {type: 'collect-existing', tabId: 7});

    assert.ok(response.error);
    assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['state']);
    assert.equal(h.tabMessages.length, 0);
  });

  await t.test('rejects image collection for a preflight job', async () => {
    const job = {...imageJob([referenceImage(1, 'reference')]), preflight_only: true, clear_preflight_uploads: true};
    const active = {jobId: job.job_id, tabId: 7, job: metadataOnly(job)};
    const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
    const h = harness({active, state: {state: 'claimed', expected_model: 'Create image'}});
    Object.assign(h.storage, {active, config});

    const response = await send(h, {type: 'collect-existing', tabId: 7});

    assert.match(response.error, /Preflight never generates an image to collect/);
    assert.equal(h.requests.length, 0);
    assert.equal(h.tabMessages.length, 0);
  });

  for (const [name, invalidJob] of [
    ['legacy active record without original job', undefined],
    ['mismatched persisted job id', {job_id: 'other-job', prompt: 'draw a cat', expected_model: 'Create image'}],
    ['missing original prompt', {job_id: 'job-1', prompt: 12, expected_model: 'Create image'}],
    ['model differs from authenticated status', {job_id: 'job-1', prompt: 'draw a cat', expected_model: 'GPT-6 Thinking'}]
  ]) await t.test(`rejects ${name} without content access`, async () => {
    const active = {jobId: 'job-1', tabId: 7, ...(invalidJob ? {job: invalidJob} : {})};
    const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
    const h = harness({active, state: {state: 'claimed', expected_model: 'Create image'}});
    Object.assign(h.storage, {active, config});

    const response = await send(h, {type: 'collect-existing', tabId: 7});

    assert.ok(response.error);
    assert.deepEqual(h.requests.map(call => call.url.split('/').at(-1)), ['state']);
    assert.equal(h.tabMessages.length, 0);
  });
});

test('lifecycle receipts are forwarded only from the exact paired active tab', async () => {
  const active = {jobId: 'job-1', tabId: 7, phase: 'prepared'};
  const config = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
  const h = harness({active, responses: {phase: {phase: 'submit_attempted'}}});
  Object.assign(h.storage, {active, config});

  const rejected = await send(h, {type: 'image-phase', jobId: 'job-1', phase: 'submit_attempted'},
    {tab: {id: 8}, url: 'https://chatgpt.com/'});
  assert.match(rejected.error, /exact paired job\/tab/);
  assert.equal(h.requests.length, 0);

  const accepted = await send(h, {type: 'image-phase', jobId: 'job-1', phase: 'submit_attempted'},
    {tab: {id: 7}, url: 'https://chatgpt.com/'});
  assert.equal(accepted.ok, true);
  assert.equal(h.requests[0].url.endsWith('/phase'), true);
  assert.deepEqual(h.requests[0].body, {client_id: 'client', job_id: 'job-1',
    phase: 'submit_attempted', tab_id: 7});
  assert.equal(h.storage.active.phase, 'submit_attempted');
});


test('adaptive timeout is exact-job bound, deletes the stalled chat, and clears active state', async () => {
  const chatPath = '/c/123e4567-e89b-12d3-a456-426614174000';
  const active = {jobId: 'job-1', tabId: 7, phase: 'remote_started', phaseChatPath: chatPath,
    job: {job_id: 'job-1', prompt: 'draw a cat', expected_model: 'Create image', mode: 'create'}};
  const h = harness({active, state: {state: 'claimed', phase: 'remote_started'},
    responses: {timeout: {state: 'failed', timed_out: true, cleanup_status: 'timeout_delete_pending', replacement_job_id: 'job-2'},
      'timeout-cleanup': {state: 'failed', timed_out: true, cleanup_status: 'deleted', replacement_job_id: 'job-2'}}});
  Object.assign(h.storage, {active, config: {token: 'secret', clientId: 'client', tabId: 7, account: 'second'}});
  const result = await send(h, {type: 'image-timeout', jobId: 'job-1', chatPath},
    {tab: {id: 7}, url: `https://chatgpt.com${chatPath}`});
  assert.equal(result.ok, true);
  assert.equal(h.storage.active, undefined);
  assert.deepEqual(h.requests.filter(item => item.url.endsWith('/timeout') || item.url.endsWith('/timeout-cleanup')).map(item => item.url.split('/').at(-1)),
    ['timeout', 'timeout-cleanup']);
  assert.ok(h.tabMessages.some(item => item.message.type === 'image-delete-timeout' && item.message.chatPath === chatPath));
});


test('fresh composer waits for a confirmed saved output and never deletes', async () => {
  const active = {jobId: 'job-1', tabId: 7};
  const h = harness({active, holdPath: '/result', responses: {
    result: {state: 'complete', cleanup_status: 'not_requested'}}});
  Object.assign(h.storage, {active, config: {token: 'secret', clientId: 'client', tabId: 7}});
  const {message, sender} = pairedImageResult();
  const completion = new Promise(resolve => h.receive(message, sender, resolve));
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.tabMessages.length, 0);
  h.releaseNetwork();
  assert.equal((await completion).ok, true);
  assert.deepEqual(h.tabMessages.map(call => call.message.type), ['image-prepare']);
  assert.equal(h.requests[0].body.cleanup_pending, false);
});

test('preserved multiple outputs prepare a fresh chat only after successful save, without deletion', async () => {
  for (const state of ['complete', 'failed']) {
    const active = {jobId: 'job-1', tabId: 7};
    const h = harness({active, holdPath: '/result', responses: {result: {state, cleanup_status: 'preserved'}}});
    Object.assign(h.storage, {active, config: {token: 'secret', clientId: 'client', tabId: 7, account: 'second'}});
    const {message, sender} = pairedImageResult({imagesBase64: ['a', 'b'], imageBase64: undefined});
    const completion = new Promise(resolve => h.receive(message, sender, resolve));
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.tabMessages.length, 0);
    h.releaseNetwork();
    await completion;
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-delete'), false);
    assert.equal(h.tabMessages.filter(call => call.message.type === 'image-prepare').length, state === 'complete' ? 1 : 0);
  }
});

test('uncertain cleanup never prepares or loses the successful result', async () => {
  for (const cleanupStatus of ['pending', 'confirmation_required', undefined, 'unknown']) {
    const active = {jobId: 'job-1', tabId: 7};
    const h = harness({active, responses: {result: {state: 'complete', cleanup_status: cleanupStatus}}});
    Object.assign(h.storage, {active, config: {token: 'secret', clientId: 'client', tabId: 7, account: 'second'}});
    const {message, sender} = pairedImageResult();
    await send(h, message, sender);
    assert.equal(h.tabMessages.some(call => call.message.type === 'image-prepare'), false);
    assert.equal(h.storage.lastJob.state, 'complete');
  }
});

test('preparation refusal keeps completed saved status and reports the draft protection', async () => {
  const active = {jobId: 'job-1', tabId: 7, job: {preserve_chat: true}};
  const h = harness({active, preparation: {error: 'Preserve the draft'},
    responses: {result: {state: 'complete', cleanup_status: 'preserved'}}});
  Object.assign(h.storage, {active, config: {token: 'secret', clientId: 'client', tabId: 7, account: 'second'}});
  const {message, sender} = pairedImageResult();
  assert.equal((await send(h, message, sender)).ok, true);
  assert.equal(h.storage.lastJob.state, 'complete');
  assert.equal(h.storage.connection.state, 'needs_tab');
});


test('more native variants than saved images are forwarded and preserved before fresh preparation', async () => {
  const active = {jobId: 'job-1', tabId: 7};
  const h = harness({active, responses: {result: {state: 'complete', cleanup_status: 'preserved', visible_variant_count: 2}}});
  Object.assign(h.storage, {active, config: {token: 'secret', clientId: 'client', tabId: 7, account: 'second'}});
  const {message, sender} = pairedImageResult({visibleVariantCount: 2});
  assert.equal((await send(h, message, sender)).ok, true);
  assert.equal(h.requests[0].body.cleanup_pending, false);
  assert.equal(h.requests[0].body.visible_variant_count, 2);
  assert.deepEqual(h.tabMessages.map(call => call.message.type), ['image-prepare']);
  assert.equal(h.storage.lastJob.cleanup_status, 'preserved');
  assert.doesNotMatch(JSON.stringify(h.storage.connection), /ครบแล้ว/);
});

test('invalid variant counts fail closed without submitting a result or deleting a chat', async () => {
  for (const visibleVariantCount of [0, -1, 1.5, '2', 101]) {
    const active = {jobId: 'job-1', tabId: 7};
    const h = harness({active});
    Object.assign(h.storage, {active, config: {token: 'secret', clientId: 'client', tabId: 7, account: 'second'}});
    const {message, sender} = pairedImageResult({visibleVariantCount});
    assert.match((await send(h, message, sender)).error, /Invalid visible generated variant count/);
    assert.equal(h.requests.length, 0);
    assert.equal(h.tabMessages.length, 0);
  }
});

test('opted-in saved single output dispatches exact owned cleanup after result receipt', async () => {
  const active = {jobId: 'job-1', tabId: 7, job: {auto_delete_saved_chat: true}, phase: 'result_captured', phaseChatPath: '/c/123e4567-e89b-12d3-a456-426614174000'};
  const h = harness({active, responses: {result: {state: 'complete', cleanup_status: 'pending'}}});
  Object.assign(h.storage, {active, config: {token: 'secret', clientId: 'client', tabId: 7}});
  const {message, sender} = pairedImageResult();
  assert.equal((await send(h, message, sender)).ok, true);
  assert.equal(h.requests[0].body.cleanup_pending, true);
  const deletion = h.tabMessages.find(call => call.message.type === 'image-delete');
  assert.equal(deletion.message.jobId, active.jobId);
  assert.equal(deletion.message.chatPath, message.chatPath);
  assert.ok(h.requests.some(call => call.url.endsWith('/cleanup')));
});

test('failed batch verification never dispatches saved-chat cleanup', async () => {
  const active = {jobId: 'job-1', tabId: 7, job: {auto_delete_saved_chat: true}, phase: 'result_captured', phaseChatPath: '/c/123e4567-e89b-12d3-a456-426614174000'};
  const h = harness({active, responses: {result: {state: 'complete', cleanup_status: 'failed'}}});
  Object.assign(h.storage, {active, config: {token: 'secret', clientId: 'client', tabId: 7}});
  const {message, sender} = pairedImageResult();
  assert.equal((await send(h, message, sender)).ok, true);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-delete'), false);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-prepare'), false);
});

test('exact pre-delete refusal preserves its chat and prepares once before recording cleanup', async () => {
  const active = {jobId: 'job-1', tabId: 7,
    job: {auto_delete_saved_chat: true}, phase: 'result_captured',
    phaseChatPath: '/c/123e4567-e89b-12d3-a456-426614174000'};
  const h = harness({active, deleteResponse: {error: 'Chat changed after generation; nothing was deleted'},
    responses: {result: {state: 'complete', cleanup_status: 'pending'}}});
  Object.assign(h.storage, {active, config: {token: 'secret', clientId: 'client', tabId: 7, account: 'second'}});
  const {message, sender} = pairedImageResult();
  const response = await send(h, message, sender);
  assert.equal(response.ok, true, response.error);
  const prepare = h.tabMessages.filter(call => call.message.type === 'image-prepare');
  assert.equal(prepare.length, 1);
  assert.equal(prepare[0].message.preserveAfterCleanupFailure, true);
  const cleanup = h.requests.find(call => call.url.endsWith('/cleanup'));
  assert.equal(cleanup.body.cleanup_status, 'preserved');
  assert.equal(cleanup.body.error, 'Chat changed after generation; nothing was deleted');
  assert.ok(h.storage.lastJob, JSON.stringify({storage: h.storage, requests: h.requests, tabMessages: h.tabMessages}));
  assert.equal(h.storage.lastJob.cleanup_status, 'preserved');
});

test('missing Delete is preserved only after the next image composer is ready', async () => {
  for (const safeToPreserve of [true, false]) {
    const active = {jobId: 'job-1', tabId: 7, job: {auto_delete_saved_chat: true}, phase: 'result_captured',
      phaseChatPath: '/c/123e4567-e89b-12d3-a456-426614174000'};
    const h = harness({active, deleteResponse: {error: 'Native Delete control unavailable. Nothing was submitted.', safeToPreserve},
      responses: {result: {state: 'complete', cleanup_status: 'pending'}}});
    Object.assign(h.storage, {active, config: {token: 'secret', clientId: 'client', tabId: 7}});
    const {message, sender} = pairedImageResult();
    assert.equal((await send(h, message, sender)).ok, true);
    assert.equal(h.tabMessages.filter(call => call.message.type === 'image-prepare').length, safeToPreserve ? 1 : 0);
    assert.equal(h.requests.find(call => call.url.endsWith('/cleanup')).body.cleanup_status,
      safeToPreserve ? 'preserved' : 'failed');
  }
});

// 2026-11-18 one-call workflow: a stall gets one fresh visible look before any timeout is believed.
const stallChat = '/c/123e4567-e89b-12d3-a456-426614174000';
const stallJob = {job_id: 'job-1', prompt: 'draw a cat', expected_model: 'Create image', mode: 'create'};
const stallActive = (extra = {}) => ({jobId: 'job-1', tabId: 7, phase: 'remote_started', phaseChatPath: stallChat, job: stallJob, ...extra});
const stallConfig = {token: 'secret', clientId: 'client', tabId: 7, account: 'second'};
const stallSender = {tab: {id: 7}, url: `https://chatgpt.com${stallChat}`};
const pastRecheck = () => ({at: Date.now() - 60000, deadline: Date.now() - 1, chatPath: stallChat});
const preservedPage = dom => ({fresh: false, input_protocol: 4, idle: false,
  error: 'Existing conversation preserved; inspect its job result instead of submitting again', result_dom: resultDom(dom)});
async function settle(turns = 12) { for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve)); }

test('a hidden-tab false stall is reloaded visibly, collected once, and the user tab is restored', async () => {
  const active = stallActive();
  const h = harness({active, allowUpdate: true, windowId: 3, activeTabs: [{id: 11}],
    inspection: preservedPage({assistant_images: 1}), state: {state: 'claimed', phase: 'remote_started'},
    responses: {result: {state: 'complete', cleanup_status: 'not_requested'}}});
  Object.assign(h.storage, {active, config: stallConfig});
  const reply = await send(h, {type: 'image-stall', jobId: 'job-1', chatPath: stallChat, deadline: Date.now() + 450000, hidden: true}, stallSender);

  assert.deepEqual({...reply}, {ok: true, recheck: true});
  assert.deepEqual(h.tabUpdates.map(update => ({...update})), [{id: 7, active: true}, {id: 7, url: `https://chatgpt.com${stallChat}`}]);
  assert.deepEqual(h.windowUpdates, [], 'Chrome focus is not taken while the tab can simply be activated');
  assert.equal(h.storage.active.stallRecheck.previousTabId, 11);
  assert.equal(h.requests.some(item => item.url.endsWith('/timeout')), false);

  h.fireAlarm();
  await settle();
  h.fireAlarm();
  await settle();
  const collects = h.tabMessages.filter(call => call.message.type === 'image-collect');
  assert.equal(collects.length, 1);
  assert.equal(collects[0].message.job.visible_output_only, true);
  assert.equal(collects[0].message.job.stall_recovered, true);
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-job'), false);
  assert.equal(h.requests.some(item => item.url.endsWith('/next') || item.url.endsWith('/timeout')), false);

  const saved = await send(h, {type: 'image-result', jobId: 'job-1', imageBase64: 'cG5n', chatPath: stallChat, stallRecovered: true}, stallSender);
  assert.equal(saved.ok, true);
  assert.equal(h.requests.find(item => item.url.endsWith('/result')).body.stall_recovered, true);
  assert.deepEqual({...h.tabUpdates.at(-1)}, {id: 11, active: true});
  assert.equal(h.storage.active, undefined);
});

test('a second stall report or a timeout during the recheck never reloads twice', async () => {
  const active = stallActive();
  const h = harness({active, allowUpdate: true, state: {state: 'claimed', phase: 'remote_started'},
    responses: {timeout: {state: 'failed', timed_out: true, cleanup_status: 'timeout_delete_pending'},
      'timeout-cleanup': {state: 'failed', timed_out: true, cleanup_status: 'deleted'}}});
  Object.assign(h.storage, {active, config: stallConfig});
  await send(h, {type: 'image-stall', jobId: 'job-1', chatPath: stallChat, deadline: Date.now() + 1000}, stallSender);
  const again = await send(h, {type: 'image-stall', jobId: 'job-1', chatPath: stallChat, deadline: Date.now() + 1000}, stallSender);
  assert.deepEqual({...again}, {ok: true, recheck: false});
  assert.equal(h.tabUpdates.filter(update => update.url).length, 1);
  const timedOut = await send(h, {type: 'image-timeout', jobId: 'job-1', chatPath: stallChat}, stallSender);
  assert.equal(timedOut.ok, true);
  assert.equal(h.tabUpdates.filter(update => update.url).length, 1);
});

test('a timeout first reloads the exact chat; only a still-empty page becomes a real timeout', async () => {
  const active = stallActive();
  const h = harness({active, allowUpdate: true, inspection: preservedPage({assistant_images: 0, conversation_images: 0}),
    state: {state: 'claimed', phase: 'remote_started'}, deleteResponse: {error: 'Native chat menu unavailable for timed-out cleanup'},
    responses: {timeout: {state: 'failed', timed_out: true, cleanup_status: 'timeout_delete_pending', replacement_job_id: 'job-2'},
      'timeout-cleanup': {state: 'failed', timed_out: true, cleanup_status: 'preserved', replacement_job_id: 'job-2'}}});
  Object.assign(h.storage, {active, config: stallConfig});
  const reply = await send(h, {type: 'image-timeout', jobId: 'job-1', chatPath: stallChat}, stallSender);
  assert.deepEqual({...reply}, {ok: true, recheck: true});
  assert.equal(h.requests.some(item => item.url.endsWith('/timeout')), false);

  h.fireAlarm();  // Inside the grace period: keep watching.
  await settle();
  assert.equal(h.requests.some(item => item.url.endsWith('/timeout')), false);

  h.storage.active.stallRecheck = pastRecheck();
  h.fireAlarm();
  await settle(20);
  const timeout = h.requests.find(item => item.url.endsWith('/timeout'));
  assert.equal(timeout.body.reason, 'no_image_returned');
  const cleanup = h.requests.find(item => item.url.endsWith('/timeout-cleanup'));
  assert.equal(cleanup.body.deleted, false);
  assert.equal(Object.hasOwn(cleanup.body, 'output_visible'), false);
  // A failed delete keeps the chat and frees the line: the next poll asks for the next job.
  assert.equal(h.storage.active, undefined);
  assert.equal(h.storage.lastJob.cleanup_status, 'preserved');
  h.fireAlarm();
  await settle(20);
  assert.equal(h.requests.some(item => item.url.endsWith('/next')), true);
});

test('a finished image found by the timed-out delete is reported for collection, not regenerated', async () => {
  const active = stallActive({stallRecheck: pastRecheck()});
  const h = harness({active, allowUpdate: true, inspection: preservedPage({assistant_images: 0, conversation_images: 0}),
    state: {state: 'claimed', phase: 'remote_started'},
    deleteResponse: {error: 'Generated output is already visible; preserve this chat and recover the result before cleanup'},
    responses: {timeout: {state: 'failed', timed_out: true, cleanup_status: 'timeout_delete_pending'},
      'timeout-cleanup': {state: 'queued', collect_only: true, cleanup_status: 'preserved'}}});
  Object.assign(h.storage, {active, config: stallConfig});
  h.fireAlarm();
  await settle(20);
  assert.equal(h.requests.find(item => item.url.endsWith('/timeout-cleanup')).body.output_visible, true);
  assert.equal(h.storage.active, undefined);
});

test('a page that stays hidden gets Chrome focus once, then is kept unchecked without deletion', async () => {
  const hiddenPage = {...preservedPage({assistant_images: 0, conversation_images: 0}), page_hidden: true};
  const active = stallActive({stallRecheck: {at: Date.now() - 11000, deadline: Date.now() + 60000, chatPath: stallChat}});
  const h = harness({active, allowUpdate: true, windowId: 3, inspection: hiddenPage,
    state: {state: 'claimed', phase: 'remote_started'},
    responses: {timeout: {state: 'failed', timed_out: true, cleanup_status: 'preserved'}}});
  Object.assign(h.storage, {active, config: stallConfig});
  h.fireAlarm();
  await settle();
  h.fireAlarm();
  await settle();
  assert.deepEqual(h.windowUpdates.map(update => ({...update})), [{id: 3, focused: true}]);
  assert.equal(h.requests.some(item => item.url.endsWith('/timeout')), false);

  h.storage.active.stallRecheck = {...pastRecheck(), focused: true};
  h.fireAlarm();
  await settle(20);
  assert.equal(h.requests.find(item => item.url.endsWith('/timeout')).body.reason, 'page_hidden_unverified');
  assert.equal(h.tabMessages.some(call => call.message.type === 'image-delete-timeout'), false);
  assert.equal(h.requests.some(item => item.url.endsWith('/timeout-cleanup')), false);
  assert.equal(h.storage.active, undefined);
});

test('a timed-out delete resumed after restart records its receipt and clears the job', async () => {
  const active = stallActive();
  const h = harness({active, deleteResponse: {error: 'Native chat menu unavailable for timed-out cleanup'},
    state: {state: 'failed', timed_out: true, cleanup_status: 'timeout_delete_pending', chat_path: stallChat},
    responses: {'timeout-cleanup': {state: 'failed', timed_out: true, cleanup_status: 'preserved'}}});
  Object.assign(h.storage, {active, config: stallConfig});
  h.fireAlarm();
  await settle(20);
  assert.equal(h.requests.find(item => item.url.endsWith('/timeout-cleanup')).body.deleted, false);
  assert.equal(h.storage.active, undefined);
  assert.equal(h.storage.lastJob.cleanup_status, 'preserved');
});

test('clean image-result completion schedules an immediate next-job poll', async () => {
  const active = {jobId: 'job-1', tabId: 7, phase: 'result_captured',
    phaseChatPath: '/c/123e4567-e89b-12d3-a456-426614174000',
    job: {job_id: 'job-1', expected_model: 'Create image', prompt: 'draw a cat', auto_delete_saved_chat: true}};
  const h = harness({active,
    responses: {result: {state: 'complete', cleanup_status: 'pending'}, 'cleanup-confirmation': {confirmed: true}},
    autoDeleteConfirmation: true});
  Object.assign(h.storage, {active, config: {clientId: 'client-id', token: 'tok', tabId: 7}});
  const reply = await new Promise(resolve => h.receive(pairedImageResult().message, pairedImageResult().sender, resolve));
  assert.equal(reply.ok, true);
  const requestsBefore = h.requests.length;
  await new Promise(resolve => setTimeout(resolve, 450));
  const afterUrls = h.requests.slice(requestsBefore).map(item => item.url);
  assert.ok(afterUrls.some(url => url.endsWith('/heartbeat')), JSON.stringify(afterUrls));
  assert.ok(afterUrls.some(url => url.endsWith('/next')), JSON.stringify(afterUrls));
});
