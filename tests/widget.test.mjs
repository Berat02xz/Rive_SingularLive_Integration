import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';
import {describe, test} from 'node:test';

// Shared harness and fixtures

const widgetPath = fileURLToPath(new URL('../RiveLink/source/output.html', import.meta.url));
const html = fs.readFileSync(widgetPath, 'utf8');
const scriptStart = html.indexOf('<script>') + 8;
const scriptEnd = html.lastIndexOf('</script>');
// Preserve character offsets as well as lines: V8 maps coverage to the HTML file.
const blankMarkup = text => text.replace(/[^\r\n]/g, ' ');
const script = blankMarkup(html.slice(0, scriptStart)) + html.slice(scriptStart, scriptEnd)
  + blankMarkup(html.slice(scriptEnd));
const exposed = [
  'widgetState', 'getAllViewModelProperties', 'fontBytesCache', 'audioDecodedCache',
  'resolveFontBytes', 'fetchAndApplyFont', 'prepareRiveGlyphFallbackFonts', 'releaseRiveGlyphFallbackFonts',
  'prefetchAudioAssets', 'fetchAndApplyAudio', 'releaseDecodedAudioCache',
  'handleListUpdate', 'applyPropsToInstance', 'readInstanceProperties', 'handleScalarUpdate',
  'normalizeScalarValue', 'updateDynamicProperties', 'onSingularValue', 'onSingularButtonClicked',
  'generateUIModel', 'handleImageUpdate', 'applyImageProperty', 'initializeRive', 'reloadRive',
  'toggleRiveRuntime', 'resizeCanvas', 'ensureFPSCounter',
  'normalizeImageFramePayload', 'defaultImageFramePayload', 'computeImageFrameLayout', 'parseSingularSvgSize',
];

// Each test executes the complete shipped script in a fresh browser/SDK sandbox.
// Only external boundaries are mocked; widget handlers are never replaced.
function createHarness() {
  const warnings = [], errors = [], publications = [], scripts = [], consoleOutput = [], timers = new Map();
  const elements = new Map();
  let nextTimer = 0, callbacks;
  const makeElement = tagName => {
    const classes = new Set();
    return {tagName, style: {}, textContent: '', width: 0, height: 0,
      classList: {add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name)},
      remove() {elements.delete(this.id);}};
  };
  for (const id of ['canvas', 'rive-fps-counter']) elements.set(id, makeElement(id));
  const sdk = {
    init(value) {callbacks = value;},
    setCustomWidgetUI(value) {publications.push(value); return {success: true};},
  };
  const context = {
    window: {addEventListener() {}, rive: {}, innerWidth: 1920, innerHeight: 1080},
    document: {
      getElementById: id => elements.get(id) || null,
      createElement: makeElement,
      body: {prepend(element) {scripts.push(element); elements.set(element.id, element);}},
    },
    SingularWidget: sdk,
    console: {
      warn: (...args) => warnings.push(args), error: (...args) => errors.push(args),
      ...Object.fromEntries(['info', 'log', 'table', 'groupCollapsed', 'groupEnd']
        .map(method => [method, (...args) => consoleOutput.push({method, args})])),
    },
    setTimeout(fn, delay) {const id = ++nextTimer; timers.set(id, {fn, delay}); return id;},
    clearTimeout(id) {timers.delete(id);},
    setInterval(fn, delay) {const id = ++nextTimer; timers.set(id, {fn, delay, interval: true}); return id;},
    clearInterval(id) {timers.delete(id);},
    fetch: async () => {throw new Error('Unexpected network request in test');},
    Uint8Array,
  };
  // In a browser, window.rive is also available as the global `rive`.
  Object.defineProperty(context, 'rive', {get: () => context.window.rive});
  vm.runInNewContext(`${script};globalThis.api={${exposed.join(',')}};`, context, {filename: widgetPath});
  return {api: context.api, context, sdk, warnings, errors, publications, scripts, consoleOutput, timers, elements,
    get callbacks() {return callbacks;},
    get fontRuntime() {return context.window.rive;},
    runTimers(delay) {
      const pending = [...timers.entries()].filter(([, timer]) => timer.delay === delay);
      for (const [id, timer] of pending) {
        if (!timers.has(id)) continue;
        if (!timer.interval) timers.delete(id);
        timer.fn();
      }
    },
  };
}

function model(name, fields) {
  const result = {viewModelName: name, fields,
    properties: Object.entries(fields).map(([name, field]) => ({name, type: field.type}))};
  result.nativeInstance = {isAliasOf(other) {return this === other;}};
  function lookup(path) {
    const parts = path.split('/');
    let current = result;
    for (const key of parts.slice(0, -1)) current = current?.fields[key]?.instance;
    return current?.fields[parts.at(-1)];
  }
  for (const type of ['string', 'number', 'boolean', 'image', 'font', 'color', 'list', 'trigger', 'artboard']) {
    result[type] = path => {const field = lookup(path); return field?.type === type ? field.accessor : null;};
  }
  result.enum = path => ['enum', 'enumType'].includes(lookup(path)?.type) ? lookup(path).accessor : null;
  result.viewModel = path => lookup(path)?.instance || null;
  return result;
}

function field(type, initial) {
  let value = initial;
  return {type, accessor: {get value() {return value;}, set value(next) {
    if (['string', 'number', 'boolean'].includes(type)) assert.equal(typeof next, type);
    value = next;
  }}};
}

function row(values = {}, name = 'Row') {
  const result = model(name, {
    id: field('string', ''), title: field('string', 'authored'), subtitle: field('string', 'subtitle'),
    visible: field('boolean', true), size__: field('number', 24), score: field('number', 5),
    ordinaryNumber: field('number', 0), normalizedNumber: field('number', 0), counter: field('number', 0),
  });
  for (const [key, value] of Object.entries(values)) result.fields[key].accessor.value = value;
  return result;
}

function list(initial) {
  return {
    rows: [...initial], removed: 0, failAdd: false,
    get length() {return this.rows.length;},
    instanceAt(i) {return this.rows[i];},
    addInstance(value) {if (this.failAdd) return false; this.rows.push(value); return true;},
    addInstanceAt(value, i) {if (this.failAdd) return false; this.rows.splice(i, 0, value); return true;},
    removeInstanceAt(i) {this.removed++; this.rows.splice(i, 1);},
    swap(a, b) {[this.rows[a], this.rows[b]] = [this.rows[b], this.rows[a]];},
  };
}

function setup(initial = [row()], itemVMName = 'Row') {
  const x = createHarness(), plays = [];
  const rows = list(initial);
  const root = model('Root', {rows: {type: 'list', accessor: rows}});
  const definitions = new Map([['Row', {properties: row().properties, defaultInstance: () => row(),
    instance: () => row({size__: 0, visible: false})}]]);
  const runtime = {viewModelInstance: root, viewModelByName: name => definitions.get(name), play: name => plays.push(name)};
  Object.assign(x.api.widgetState, {r: runtime, stateMachineName: 'Machine', _findVMNameForInstance: inst => inst?.viewModelName});
  const prop = {type: 'list', path: 'rows', ownerInstance: root, accessor: rows, itemVMName};
  return Object.assign(x, {rows, prop, root, runtime, plays, definitions,
    apply: data => x.api.handleListUpdate(prop, data)});
}

function discover(x) {
  const discovered = x.api.getAllViewModelProperties(x.runtime);
  Object.assign(x.api.widgetState, {
    riveProps: discovered.props, vmMetadata: discovered.vmMetadata,
    defaultVMName: discovered.defaultVMName, globalViewModelNames: discovered.globalViewModelNames,
  });
  return discovered;
}

function setupViewModels(main, globals = {}, assets = {}) {
  const x = setup();
  Object.assign(x.runtime, {
    viewModelInstance: main,
    defaultViewModel: () => ({name: main.viewModelName, properties: main.properties}),
    globalViewModelNames: () => Object.keys(globals),
    globalViewModelInstance: name => globals[name],
  });
  for (const [name, instance] of Object.entries(globals)) x.definitions.set(name, {name, properties: instance.properties});
  Object.assign(x.api.widgetState, assets);
  const discovered = discover(x);
  x.api.widgetState.riveReady = true;
  return Object.assign(x, {discovered});
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {resolve = yes; reject = no;});
  return {promise, resolve, reject};
}

// Flush background image/font work through an event-loop turn, without sleeping.
const flushAsync = () => new Promise(resolve => setImmediate(resolve));
const plain = value => JSON.parse(JSON.stringify(value));
const bytesResponse = (bytes = [1, 2, 3]) => ({ok: true, arrayBuffer: async () => Uint8Array.from(bytes).buffer});

function installLifecycleRuntime(x, {root = model('Main', {}), artboards = ['Main'], machines = ['Machine']} = {}) {
  const instances = [], releasedArtboards = [];
  const file = {
    artboardCount: () => artboards.length,
    artboardByIndex(index) {return {name: artboards[index], delete() {releasedArtboards.push(index);}};},
    defaultArtboard() {return {name: artboards[0], delete() {releasedArtboards.push('default');}};},
  };
  Object.assign(x.fontRuntime, {
    Fit: {Contain: 'Contain', Cover: 'Cover'}, Layout: class {constructor(options) {Object.assign(this, options);}},
    Rive: class {
      constructor(config) {
        this.config = config; this.file = file; this.activeArtboard = config.artboard || artboards[0];
        this.stateMachineNames = machines;
        this.playingStateMachineNames = machines.length ? [config.stateMachine || machines[0]] : [];
        this.viewModelInstance = root; this.plays = []; this.cleanups = 0; this.resizes = 0;
        instances.push(this);
      }
      defaultViewModel() {return {name: root.viewModelName, properties: root.properties};}
      globalViewModelNames() {return [];}
      cleanup() {this.cleanups++;}
      play(name) {this.plays.push(name);}
      resizeDrawingSurfaceToCanvas() {this.resizes++;}
      enableFPSCounter(callback) {this.fpsCallback = callback;}
    },
  });
  Object.assign(x.api.widgetState, {runtime: 'webgl2', layoutFit: 'Contain'});
  return {instances, file, releasedArtboards};
}

describe('Fonts, audio, and images', () => {
  test('fonts: Google API weight selection upgrades HTTP font URLs to HTTPS', async () => {
    const x = createHarness(), requests = [];
    x.context.fetch = async url => {
      requests.push(url);
      return requests.length === 1
        ? {ok: true, json: async () => ({items: [{files: {regular: 'http://fonts.test/regular.ttf', 700: 'http://fonts.test/bold.ttf'}}]})}
        : bytesResponse([7, 0, 0]);
    };
    const bytes = await x.api.resolveFontBytes({family: 'Example Family', weight: 700});
    assert.match(requests[0], /family=Example%20Family/);
    assert.equal(requests[1], 'https://fonts.test/bold.ttf');
    assert.deepEqual([...bytes], [7, 0, 0]);
  });

  test('fonts: unavailable API falls back to the matching GitHub static font', async () => {
    const x = createHarness(), requests = [];
    x.context.fetch = async url => {
      requests.push(url);
      return url.endsWith('/static/ExampleFamily-Bold.ttf') ? bytesResponse([7]) : {ok: false};
    };
    assert.deepEqual([...await x.api.resolveFontBytes({family: 'Example Family', weight: '700'})], [7]);
    assert.ok(requests.includes('https://raw.githubusercontent.com/google/fonts/main/ofl/examplefamily/static/ExampleFamily-Bold.ttf'));
  });

  test('fonts: Inter fallback is shared when neither API nor GitHub has the family', async () => {
    const x = createHarness(), requests = [];
    x.context.fetch = async url => {
      requests.push(url);
      return url === 'https://cdn.rive.app/runtime/flutter/inter.ttf' ? bytesResponse([9]) : {ok: false};
    };
    for (const family of ['Missing One', 'Missing Two']) {
      assert.deepEqual([...await x.api.resolveFontBytes({family})], [9]);
    }
    assert.equal(requests.filter(url => url.endsWith('/inter.ttf')).length, 1);
  });

  test('fonts: concurrent requests share bytes but callers receive independent buffers', async () => {
    const x = createHarness(), gate = deferred();
    let requests = 0;
    x.context.fetch = async () => {
      requests++;
      await gate.promise;
      return requests === 1
        ? {ok: true, json: async () => ({items: [{files: {regular: 'https://fonts.test/a.ttf'}}]})}
        : bytesResponse([1, 2]);
    };
    const a = x.api.resolveFontBytes({family: 'Example'}), b = x.api.resolveFontBytes({family: 'Example', weight: '400', subset: 'auto'});
    gate.resolve();
    const [first, second] = await Promise.all([a, b]);
    assert.equal(requests, 2);
    first[0] = 99;
    assert.equal(second[0], 1);
    assert.equal((await x.api.resolveFontBytes({family: 'Example'}))[0], 1);
  });

  test('fonts: failed requests are evicted so the same selection can be retried', async () => {
    const x = createHarness();
    x.context.fetch = async () => ({ok: false});
    await assert.rejects(x.api.resolveFontBytes({family: 'Retry'}), /Fallback font request failed/);
    assert.equal(x.api.fontBytesCache.size, 0);
    x.context.fetch = async url => url.endsWith('/inter.ttf') ? bytesResponse([4]) : {ok: false};
    assert.deepEqual([...await x.api.resolveFontBytes({family: 'Retry'})], [4]);
  });

  test('fonts: latest selection wins even when the previous decode finishes later', async () => {
    const main = model('Main', {font: field('font', null)}), x = setupViewModels(main);
    const first = deferred(), second = deferred(), applied = [], released = [];
    x.api.fontBytesCache.set('First|400|normal|auto', Promise.resolve(Uint8Array.of(1)));
    x.api.fontBytesCache.set('Second|400|normal|auto', Promise.resolve(Uint8Array.of(2)));
    x.fontRuntime.decodeFont = bytes => bytes[0] === 1 ? first.promise : second.promise;
    const a = x.api.onSingularValue({font: {fontData: {family: 'First'}}});
    await flushAsync();
    const b = x.api.onSingularValue({font: {fontData: {family: 'Second'}}});
    await flushAsync();
    const secondFont = {unref() {released.push('second');}};
    second.resolve(secondFont); await b;
    applied.push(main.font('font').value);
    first.resolve({unref() {released.push('first');}}); await a;
    assert.equal(main.font('font').value, secondFont);
    assert.deepEqual(applied, [secondFont]);
    assert.deepEqual(released, ['second', 'first']);
  });

  test('fonts: a reload cannot receive a decoded font intended for the previous accessor', async () => {
    const x = setupViewModels(model('Main', {font: field('font', null)})), gate = deferred();
    const old = x.runtime.viewModelInstance.font('font');
    let released = 0;
    x.api.fontBytesCache.set('Example|400|normal|auto', gate.promise);
    x.fontRuntime.decodeFont = async () => ({unref() {released++;}});
    const apply = x.api.onSingularValue({font: {family: 'Example'}});
    x.api.widgetState.dataBoundFontProperties = {font: {accessor: {value: 'new instance'}}};
    gate.resolve(Uint8Array.of(1)); await apply;
    assert.equal(old.value, null);
    assert.equal(x.api.widgetState.dataBoundFontProperties.font.accessor.value, 'new instance');
    assert.equal(released, 1);
  });

  test('fonts: identical selections do not decode again or reload the animation', async () => {
    const x = setupViewModels(model('Main', {font: field('font', null)}));
    let decodes = 0;
    x.api.widgetState.fileUrl = 'https://files.test/a.riv';
    x.api.fontBytesCache.set('Example|400|normal|auto', Promise.resolve(Uint8Array.of(1)));
    x.fontRuntime.decodeFont = async () => {decodes++; return {unref() {}};};
    const payload = {font: {fontData: {family: 'Example', weight: 400}}};
    await x.api.onSingularValue(payload); await x.api.onSingularValue(payload);
    assert.equal(decodes, 1);
    assert.equal(x.api.widgetState.r, x.runtime);
    assert.equal(x.publications.length, 0);
  });

  for (const failure of ['throw', 'null']) {
    test(`fonts: ${failure} decode preserves the authored font`, async () => {
      const authored = {}, x = setupViewModels(model('Main', {font: field('font', authored)}));
      x.api.fontBytesCache.set('Example|400|normal|auto', Promise.resolve(Uint8Array.of(1)));
      x.fontRuntime.decodeFont = async () => {if (failure === 'throw') throw Error('bad font'); return null;};
      await x.api.onSingularValue({font: {family: 'Example'}});
      assert.equal(x.runtime.viewModelInstance.font('font').value, authored);
    });
  }

  test('fonts: glyph fallback retains its wrapper until runtime teardown', async () => {
    const x = createHarness(), callbacks = [];
    let decodes = 0, released = 0;
    const font = {unref() {released++;}};
    x.context.fetch = async () => bytesResponse();
    x.fontRuntime.decodeFont = async () => {decodes++; return font;};
    x.fontRuntime.RiveFont = {setFallbackFontCallback(callback) {callbacks.push(callback);}};
    await x.api.prepareRiveGlyphFallbackFonts();
    await x.api.prepareRiveGlyphFallbackFonts();
    assert.deepEqual([...callbacks.at(-1)()], [font]);
    assert.equal(decodes, 1); assert.equal(released, 0);
    x.api.releaseRiveGlyphFallbackFonts();
    assert.equal(callbacks.at(-1), null); assert.equal(released, 1);
    assert.equal(x.api.widgetState.fallbackFontWrappers.length, 0);
  });

  test('fonts: failed bound assignment still releases the decoded wrapper', async () => {
    const main = model('Main', {font: field('font', null)}), x = setupViewModels(main);
    Object.defineProperty(main.font('font'), 'value', {set() {throw Error('accessor disposed');}});
    x.api.fontBytesCache.set('Example|400|normal|auto', Promise.resolve(Uint8Array.of(1)));
    let released = 0;
    x.fontRuntime.decodeFont = async () => ({unref() {released++;}});
    await x.callbacks.onValue({font: {fontData: {family: 'Example'}}});
    assert.equal(released, 1);
    assert.equal(x.warnings.length, 1);
  });

  test('fonts: unsupported glyph fallback APIs leave the runtime usable without a network request', async () => {
    const x = createHarness();
    x.context.fetch = () => assert.fail('unsupported runtimes must not fetch fallback fonts');
    await x.api.prepareRiveGlyphFallbackFonts();
    assert.equal(x.api.widgetState.fallbackFontWrappers.length, 0);
  });

  test('fonts: family, weight and subset selections have independent cache entries', async () => {
    const x = createHarness();
    const inputs = [{family: 'Example', weight: '400'}, {family: 'Example', weight: '700'},
      {family: 'Example', weight: '400', subset: 'latin'}, {family: 'Other', weight: '400'}];
    x.context.fetch = async url => url.includes('googleapis.com')
      ? {ok: true, json: async () => ({items: [{files: {regular: 'https://fonts.test/a.ttf'}}]})}
      : bytesResponse();
    await Promise.all(inputs.map(value => x.api.resolveFontBytes(value)));
    assert.deepEqual([...x.api.fontBytesCache.keys()].sort(), ['Example|400|normal|auto', 'Example|400|normal|latin', 'Example|700|normal|auto', 'Other|400|normal|auto']);
  });

  test('audio: prefetched audio is reused for applies and released once during teardown', async () => {
    const x = setup(), applied = [];
    let requests = 0, decodes = 0, released = 0;
    const decoded = {unref() {released++;}};
    x.context.fetch = async url => {assert.equal(url, 'https://media.test/a.mp3'); requests++; return bytesResponse();};
    x.fontRuntime.decodeAudio = async () => {decodes++; return decoded;};
    x.api.widgetState.audioAssetUrls = {Music: '//media.test/a.mp3'};
    x.api.widgetState.referencedAudioAssets = {Music: {asset: {setAudioSource: value => applied.push(value)}}};
    await x.api.prefetchAudioAssets(); await x.api.prefetchAudioAssets();
    await x.api.fetchAndApplyAudio('Music');
    assert.deepEqual(applied, [decoded]);
    assert.equal(requests, 1); assert.equal(decodes, 1); assert.equal(released, 0);
    x.api.releaseDecodedAudioCache(); x.api.releaseDecodedAudioCache();
    assert.equal(released, 1); assert.equal(Object.keys(x.api.audioDecodedCache).length, 0);
  });

  for (const failure of ['http', 'fetch', 'decode', 'null']) {
    test(`audio: ${failure} failure keeps the authored source and permits retry`, async () => {
      const x = setup(), applied = [];
      x.api.widgetState.audioAssetUrls = {Music: 'media.test/a.mp3'};
      x.api.widgetState.referencedAudioAssets = {Music: {asset: {setAudioSource: value => applied.push(value)}}};
      x.context.fetch = async () => {if (failure === 'fetch') throw Error('offline'); return failure === 'http' ? {ok: false} : bytesResponse();};
      x.fontRuntime.decodeAudio = async () => {if (failure === 'decode') throw Error('bad audio'); return null;};
      await x.api.fetchAndApplyAudio('Music');
      assert.equal(applied.length, 0); assert.equal(Object.keys(x.api.audioDecodedCache).length, 0);
      x.context.fetch = async () => bytesResponse();
      const decoded = {unref() {}};
      x.fontRuntime.decodeAudio = async () => decoded;
      await x.api.fetchAndApplyAudio('Music');
      assert.deepEqual(applied, [decoded]);
    });
  }

  test('audio: a replaced asset cannot receive a late decode', async () => {
    const x = setup(), gate = deferred(), applied = [];
    x.api.widgetState.audioAssetUrls = {Music: 'https://media.test/a.mp3'};
    x.api.widgetState.referencedAudioAssets = {Music: {asset: {setAudioSource: () => applied.push('old')}}};
    x.context.fetch = async () => bytesResponse();
    x.fontRuntime.decodeAudio = () => gate.promise;
    const pending = x.api.fetchAndApplyAudio('Music');
    await flushAsync();
    x.api.widgetState.referencedAudioAssets.Music.asset = {setAudioSource: () => applied.push('new')};
    gate.resolve({unref() {}}); await pending;
    assert.deepEqual(applied, []); assert.equal(x.warnings.length, 0);
  });

  for (const [kind, value] of [
    ['string', 'https://media.test/a.mp3'], ['url', {url: 'https://media.test/a.mp3'}],
    ['src', {src: 'https://media.test/a.mp3'}], ['audio', {audio: 'https://media.test/a.mp3'}],
    ['file', {file: 'https://media.test/a.mp3'}], ['empty', null],
  ]) {
    test(`audio: Singular ${kind} payload is routed without leaking into property updates`, async () => {
      const x = setup(); x.api.widgetState.riveReady = true;
      x.api.widgetState.referencedAudioAssets.Music = {asset: {}};
      await x.api.onSingularValue({Music: value});
      assert.equal(x.api.widgetState.audioAssetUrls.Music, value ? 'https://media.test/a.mp3' : '');
      assert.equal(x.api.widgetState.pendingInitialValues.Music, undefined);
    });
  }

  function imageFixture() {
    const authored = {}, image = field('image', authored);
    const x = setupViewModels(model('Main', {photo: image}));
    const prop = x.discovered.props.photo;
    return {x, prop, authored, accessor: image.accessor};
  }

  test('images: URL normalization, decode, assignment and play work even if already playing', async () => {
    const {x, prop, accessor} = imageFixture(), requests = [], decoded = {};
    x.runtime.isPlaying = true;
    x.context.fetch = async url => {requests.push(url); return bytesResponse([7]);};
    x.fontRuntime.decodeImage = async bytes => {assert.deepEqual([...bytes], [7]); return decoded;};
    await x.api.handleImageUpdate('photo', prop, '//media.test/a.png');
    assert.deepEqual(requests, ['https://media.test/a.png']);
    assert.equal(accessor.value, decoded); assert.deepEqual(x.plays, ['Machine']);
    await x.api.handleImageUpdate('photo', prop, 'https://media.test/a.png');
    assert.equal(requests.length, 1); assert.equal(x.plays.length, 1);
  });

  test('images: out-of-order responses cannot overwrite the newest image', async () => {
    const {x, prop, accessor} = imageFixture(), first = deferred(), second = deferred();
    x.context.fetch = url => url.endsWith('a.png') ? first.promise : second.promise;
    x.fontRuntime.decodeImage = async bytes => ({id: bytes[0]});
    const a = x.api.handleImageUpdate('photo', prop, 'https://media.test/a.png');
    const b = x.api.handleImageUpdate('photo', prop, 'https://media.test/b.png');
    second.resolve(bytesResponse([2])); await b;
    first.resolve(bytesResponse([1])); await a;
    assert.equal(accessor.value.id, 2); assert.equal(x.plays.length, 1);
    assert.equal(prop.currentImageUrl, 'https://media.test/b.png');
  });

  test('images: reselecting the applied URL cancels a different pending image', async () => {
    const {x, prop, accessor} = imageFixture(), gate = deferred(), original = {};
    x.context.fetch = async () => bytesResponse(); x.fontRuntime.decodeImage = async () => original;
    await x.api.handleImageUpdate('photo', prop, 'https://media.test/a.png');
    x.context.fetch = () => gate.promise;
    const pending = x.api.handleImageUpdate('photo', prop, 'https://media.test/b.png');
    await x.api.handleImageUpdate('photo', prop, 'https://media.test/a.png');
    gate.resolve(bytesResponse()); await pending;
    assert.equal(accessor.value, original); assert.equal(prop.pendingImageUrl, null);
    assert.equal(x.plays.length, 1);
  });

  test('images: duplicate pending URLs share a request and stale instances receive no assignment', async () => {
    const {x, prop, accessor, authored} = imageFixture(), gate = deferred(); let requests = 0;
    x.context.fetch = async () => {requests++; return gate.promise;};
    x.fontRuntime.decodeImage = async () => ({});
    const pending = x.api.handleImageUpdate('photo', prop, 'media.test/a.png');
    await x.api.handleImageUpdate('photo', prop, 'media.test/a.png');
    x.api.widgetState.r = {play() {assert.fail('stale image resumed a new instance');}};
    gate.resolve(bytesResponse()); await pending;
    assert.equal(requests, 1); assert.equal(accessor.value, authored); assert.equal(x.plays.length, 0);
  });

  for (const failure of ['http', 'fetch', 'decode', 'null']) {
    test(`images: ${failure} failure preserves the previous picture and allows retry`, async () => {
      const {x, prop, accessor, authored} = imageFixture();
      x.context.fetch = async () => {if (failure === 'fetch') throw Error('offline'); return failure === 'http' ? {ok: false, status: 404} : bytesResponse();};
      x.fontRuntime.decodeImage = async () => {if (failure === 'decode') throw Error('bad image'); return null;};
      await x.api.handleImageUpdate('photo', prop, 'https://media.test/a.png');
      assert.equal(accessor.value, authored); assert.equal(prop.pendingImageUrl, null);
      assert.equal(x.warnings.length, 1); assert.equal(x.plays.length, 0);
      const decoded = {}; x.context.fetch = async () => bytesResponse(); x.fontRuntime.decodeImage = async () => decoded;
      await x.api.handleImageUpdate('photo', prop, 'https://media.test/a.png');
      assert.equal(accessor.value, decoded); assert.equal(x.plays.length, 1);
    });
  }

  test('images: empty values keep the authored image without fetching or playing', async () => {
    const {x, prop, accessor, authored} = imageFixture();
    for (const value of ['', null, undefined, {url: ''}, {url: '', zoom: 2}]) {
      await x.api.handleImageUpdate('photo', prop, value);
    }
    assert.equal(accessor.value, authored); assert.equal(x.plays.length, 0); assert.equal(x.warnings.length, 0);
  });

  function installImageFrameMocks(x, {
    naturalWidth = 800, naturalHeight = 600, failImageLoad = false,
    failContext = false, failTileContext = false, failToBlob = false,
    legacyBlob = false, failFileReader = false, bakedBytes = [42, 43],
  } = {}) {
    const canvases = [], revoked = [], createdUrls = [];
    let nextUrlId = 0;
    x.context.Blob = class MockBlob {
      constructor(parts, opts) {this.parts = parts; this.type = opts?.type || '';}
    };
    x.context.URL = {
      createObjectURL(blob) {const id = `blob:${++nextUrlId}`; createdUrls.push({id, blob}); return id;},
      revokeObjectURL(id) {revoked.push(id);},
    };
    x.context.Image = class MockImage {
      set src(value) {
        this._src = value;
        queueMicrotask(() => {
          if (failImageLoad) {this.onerror?.(new Error('decode error')); return;}
          this.naturalWidth = naturalWidth;
          this.naturalHeight = naturalHeight;
          this.onload?.();
        });
      }
    };
    x.context.FileReader = class MockFileReader {
      readAsArrayBuffer(blob) {
        queueMicrotask(() => {
          if (failFileReader) {this.error = new Error('reader fail'); this.onerror?.(); return;}
          this.result = Uint8Array.from(blob.bytes).buffer;
          this.onload?.();
        });
      }
    };
    const origCreateElement = x.context.document.createElement;
    x.context.document.createElement = tagName => {
      if (tagName !== 'canvas') return origCreateElement(tagName);
      const ops = [];
      const canvasIndex = canvases.length;
      const canvas = {
        tagName: 'canvas', width: 0, height: 0, ops,
        getContext(kind) {
          assert.equal(kind, '2d');
          if (canvasIndex === 0 && failContext) return null;
          if (canvasIndex > 0 && failTileContext) return null;
          return {
            set fillStyle(value) {ops.push(['fillStyle', value]);},
            save() {ops.push(['save']);},
            restore() {ops.push(['restore']);},
            translate(tx, ty) {ops.push(['translate', tx, ty]);},
            scale(sx, sy) {ops.push(['scale', sx, sy]);},
            drawImage(img, ...args) {ops.push(['drawImage', ...args]);},
            createPattern(tile, repetition) {ops.push(['createPattern', tile.width, tile.height, repetition]); return {tile, repetition};},
            fillRect(rx, ry, rw, rh) {ops.push(['fillRect', rx, ry, rw, rh]);},
          };
        },
        toBlob(cb, mime) {
          ops.push(['toBlob', mime]);
          if (failToBlob) {cb(null); return;}
          const blob = legacyBlob
            ? {bytes: bakedBytes}
            : {arrayBuffer: async () => Uint8Array.from(bakedBytes).buffer};
          cb(blob);
        },
      };
      canvases.push(canvas);
      return canvas;
    };
    return {canvases, revoked, createdUrls};
  }

  test('imageframe: payload normalization clamps zoom, validates mode, and handles legacy and invalid inputs', () => {
    const {api} = createHarness();
    assert.deepEqual(plain(api.normalizeImageFramePayload(null)), {
      url: '', zoom: 1, offsetX: 0, offsetY: 0, repeat: false, flipX: false, flipY: false, mode: 'cover',
    });
    assert.deepEqual(plain(api.normalizeImageFramePayload(42)), {
      url: '', zoom: 1, offsetX: 0, offsetY: 0, repeat: false, flipX: false, flipY: false, mode: 'cover',
    });
    assert.deepEqual(plain(api.normalizeImageFramePayload('//media.test/a.png', {mode: 'contain'})), {
      url: 'https://media.test/a.png', zoom: 1, offsetX: 0, offsetY: 0, repeat: false, flipX: false, flipY: false, mode: 'contain',
    });
    assert.deepEqual(plain(api.normalizeImageFramePayload({
      url: 'media.test/b.png', zoom: 99, offsetX: 0.25, offsetY: NaN, repeat: true, flipX: 1, flipY: true, mode: 'bad',
    }, {mode: 'invalid'})), {
      url: 'https://media.test/b.png', zoom: 8, offsetX: 0.25, offsetY: 0, repeat: true, flipX: false, flipY: true, mode: 'cover',
    });
    assert.equal(api.normalizeImageFramePayload({url: 'https://a.test/x.png', zoom: 0.01}).zoom, 0.1);
    assert.equal(api.defaultImageFramePayload(123).url, '');
  });

  test('imageframe: computeImageFrameLayout matches cover, contain, stretch, zoom, and offsets', () => {
    const {api} = createHarness();
    assert.equal(api.computeImageFrameLayout({boxWidth: 0, boxHeight: 100, imageWidth: 100, imageHeight: 100}), null);
    const cover = api.computeImageFrameLayout({boxWidth: 160, boxHeight: 90, imageWidth: 100, imageHeight: 100, mode: 'cover', zoom: 2, offsetX: 0.1, offsetY: -0.2});
    assert.deepEqual(plain(cover.frame), {left: 0, top: 0, width: 160, height: 90});
    assert.equal(cover.image.width, 320); assert.equal(cover.image.height, 320);
    assert.equal(cover.image.left, (160 - 320) / 2 + 16);
    assert.equal(cover.image.top, (90 - 320) / 2 - 18);
    const contain = api.computeImageFrameLayout({boxWidth: 160, boxHeight: 90, imageWidth: 100, imageHeight: 100, mode: 'contain'});
    assert.equal(contain.image.width, 90); assert.equal(contain.image.height, 90);
    const stretch = api.computeImageFrameLayout({boxWidth: 160, boxHeight: 90, imageWidth: 100, imageHeight: 100, mode: 'stretch', zoom: 'bad'});
    assert.equal(stretch.image.width, 160); assert.equal(stretch.image.height, 90);
  });

  test('imageframe: default payload uses fast path; framing bakes on canvas, caches source, and resets without refetch', async () => {
    const {x, prop, accessor} = imageFixture();
    const mocks = installImageFrameMocks(x, {naturalWidth: 1600, naturalHeight: 900, bakedBytes: [9, 8]});
    let fetches = 0, unreffed = 0;
    x.context.fetch = async () => {fetches++; return {ok: true, headers: {get: () => 'image/png'}, arrayBuffer: async () => Uint8Array.of(5, 6).buffer};};
    x.fontRuntime.decodeImage = async bytes => ({bytes: [...bytes], unref() {unreffed++;}});

    // Untouched default payload takes fast path (no canvas created)
    await x.api.handleImageUpdate('photo', prop, {url: 'https://media.test/a.png', zoom: 1, offsetX: 0, offsetY: 0, repeat: false, flipX: false, flipY: false, mode: 'cover'});
    assert.equal(fetches, 1); assert.equal(mocks.canvases.length, 0);
    assert.deepEqual(accessor.value.bytes, [5, 6]); assert.equal(unreffed, 1);

    // Zoom + offset + mode triggers canvas bake and caches source image
    await x.api.handleImageUpdate('photo', prop, {url: 'https://media.test/a.png', zoom: 2, offsetX: 0.25, offsetY: -0.1, mode: 'contain'});
    assert.equal(fetches, 2); assert.equal(mocks.canvases.length, 1);
    assert.equal(mocks.canvases[0].width, 1600); assert.equal(mocks.canvases[0].height, 900);
    assert.equal(mocks.revoked.length, 1);
    assert.deepEqual(accessor.value.bytes, [9, 8]);

    // Second framing edit on the same URL reuses cached source without fetching
    await x.api.handleImageUpdate('photo', prop, {url: 'https://media.test/a.png', zoom: 1.5, mode: 'stretch'});
    assert.equal(fetches, 2); assert.equal(mocks.canvases.length, 2);

    // Resetting back to default framing reuses cached source bytes without fetching or baking
    await x.api.handleImageUpdate('photo', prop, {url: 'https://media.test/a.png', zoom: 1, offsetX: 0, offsetY: 0, repeat: false, flipX: false, flipY: false, mode: 'cover'});
    assert.equal(fetches, 2); assert.equal(mocks.canvases.length, 2);
    assert.deepEqual(accessor.value.bytes, [5, 6]);

    // Switching to a new URL clears the cached source image
    await x.api.handleImageUpdate('photo', prop, 'https://media.test/b.png');
    assert.equal(fetches, 3); assert.equal(prop.cachedSourceUrl, null);
  });

  test('imageframe: pure flip preserves source aspect; repeat tiles with pattern; flip+zoom uses framing aspect', async () => {
    const {x, prop} = imageFixture();
    const mocks = installImageFrameMocks(x, {naturalWidth: 500, naturalHeight: 500});
    x.context.fetch = async () => bytesResponse([1]);
    x.fontRuntime.decodeImage = async () => ({});

    // Pure flipX keeps 500x500 source dimensions instead of cropping to 16:9
    await x.api.handleImageUpdate('photo', prop, {url: 'https://media.test/logo.png', flipX: true});
    assert.equal(mocks.canvases[0].width, 500); assert.equal(mocks.canvases[0].height, 500);
    assert.deepEqual(mocks.canvases[0].ops.slice(0, 3), [['save'], ['translate', 500, 0], ['scale', -1, 1]]);

    // FlipY + repeat tiles via createPattern on a 16:9 frame
    await x.api.handleImageUpdate('photo', prop, {url: 'https://media.test/logo.png', repeat: true, flipY: true, zoom: 0.5});
    const repeatCanvas = mocks.canvases[1];
    assert.equal(repeatCanvas.width, 500); assert.equal(repeatCanvas.height, Math.round(500 / (16 / 9)));
    assert.ok(repeatCanvas.ops.some(op => op[0] === 'scale' && op[1] === 1 && op[2] === -1));
    assert.ok(repeatCanvas.ops.some(op => op[0] === 'createPattern' && op[3] === 'repeat'));
    assert.ok(repeatCanvas.ops.some(op => op[0] === 'fillRect'));
    // Large source images are capped at 1920px on the baked canvas
    const big = imageFixture();
    const bigMocks = installImageFrameMocks(big.x, {naturalWidth: 4000, naturalHeight: 3000});
    big.x.context.fetch = async () => bytesResponse([1]);
    big.x.fontRuntime.decodeImage = async () => ({});
    await big.x.api.handleImageUpdate('photo', big.prop, {url: 'https://media.test/big.png', zoom: 1.2});
    assert.equal(bigMocks.canvases[0].width, 1920); assert.equal(bigMocks.canvases[0].height, 1080);
  });

  test('imageframe: Singular SVG zero natural dimensions fall back to _w...h... URL size and CEF 75 FileReader works', async () => {
    const {x, prop, accessor} = imageFixture();
    const mocks = installImageFrameMocks(x, {naturalWidth: 0, naturalHeight: 0, legacyBlob: true, bakedBytes: [77, 88]});
    x.context.fetch = async () => bytesResponse([1]);
    x.fontRuntime.decodeImage = async bytes => ({bytes: [...bytes]});

    assert.equal(x.api.parseSingularSvgSize('https://other.test/a_w100h50.svg'), null);
    assert.equal(x.api.parseSingularSvgSize('https://assets.singular.live/a.svg'), null);
    assert.equal(x.api.parseSingularSvgSize('https://assets.singular.live/a_w0h50.svg'), null);
    assert.equal(x.api.parseSingularSvgSize('https://assets.singular.live/a_w100h0.svg'), null);

    await x.api.handleImageUpdate('photo', prop, {url: 'https://assets.singular.live/icon_w400h200.svg', flipX: true});
    assert.equal(mocks.canvases[0].width, 400); assert.equal(mocks.canvases[0].height, 200);
    assert.deepEqual(accessor.value.bytes, [77, 88]);
  });

  for (const [label, opts] of [
    ['image load error', {failImageLoad: true}],
    ['zero dimensions', {naturalWidth: 0, naturalHeight: 0}],
    ['missing 2d context', {failContext: true}],
    ['missing tile context', {failTileContext: true}],
    ['toBlob failure', {failToBlob: true}],
    ['FileReader failure', {legacyBlob: true, failFileReader: true}],
  ]) {
    test(`imageframe: ${label} preserves previous image and permits retry`, async () => {
      const {x, prop, accessor, authored} = imageFixture();
      installImageFrameMocks(x, opts);
      x.context.fetch = async () => bytesResponse([1]);
      x.fontRuntime.decodeImage = async () => ({ok: true});
      await x.api.handleImageUpdate('photo', prop, {url: 'https://media.test/a.png', repeat: true, zoom: 1.5});
      assert.equal(accessor.value, authored);
      assert.equal(x.warnings.length, 1);

      installImageFrameMocks(x, {naturalWidth: 640, naturalHeight: 360});
      await x.api.handleImageUpdate('photo', prop, {url: 'https://media.test/a.png', repeat: true, zoom: 1.5});
      assert.deepEqual(accessor.value, {ok: true});
    });
  }

  test('imageframe: stale bake generation or runtime swap cancels without applying and unrefs late decode', async () => {
    const {x, prop, accessor, authored} = imageFixture();
    const fetchGate = deferred();
    let unreffed = 0;
    installImageFrameMocks(x, {naturalWidth: 400, naturalHeight: 400});
    x.context.fetch = () => fetchGate.promise;
    x.fontRuntime.decodeImage = async () => ({unref() {unreffed++;}});

    const pending = x.api.handleImageUpdate('photo', prop, {url: 'https://media.test/a.png', zoom: 2});
    x.api.widgetState.r = {};
    fetchGate.resolve(bytesResponse([1]));
    await pending;
    assert.equal(accessor.value, authored);
    assert.equal(unreffed, 0);
  });

  test('JSON images: initial assignment fills both slots; a change fills previous/new slots and fires the fade trigger', async () => {
    let triggers = 0;
    const entry = model('Row', {id: field('string', 'a'), photo: field('image', null), photo__: field('image', null),
      photoUpdate__: {type: 'trigger', accessor: {trigger() {triggers++;}}}});
    const x = setup([entry]);
    x.context.fetch = async url => bytesResponse([url.endsWith('a.png') ? 1 : 2]);
    x.fontRuntime.decodeImage = async bytes => ({id: bytes[0]});
    x.apply([{id: 'a', photo: 'https://media.test/a.png'}]); await flushAsync();
    assert.equal(entry.image('photo').value, entry.image('photo__').value); assert.equal(triggers, 0);
    x.apply([{id: 'a', photo: 'https://media.test/b.png'}]); await flushAsync();
    assert.equal(entry.image('photo__').value.id, 1); assert.equal(entry.image('photo').value.id, 2);
    assert.equal(triggers, 1);
    x.apply([{id: 'a', photo: 'https://media.test/b.png'}]); await flushAsync();
    assert.equal(triggers, 1);
    assert.equal(x.plays.length, 4); // Two list updates and their two completed image assignments.
  });

  test('JSON images: invalid URLs are reported while unrelated row fields still apply', () => {
    const entry = model('Row', {title: field('string', 'old'), photo: field('image', null)}), x = setup([entry]);
    x.apply([{title: 'updated', photo: {url: 'unsupported object'}}]);
    assert.equal(entry.string('title').value, 'updated'); assert.equal(entry.image('photo').value, null);
    assert.equal(x.warnings.length, 1);
    assert.equal(x.warnings[0][1].properties[0].path, 'rows/0/photo');
  });

  // Rive's instanceAt() returns new JS wrappers around the same native row.
  function useNativeAliases(rows) {
    const instanceAt = rows.instanceAt.bind(rows);
    rows.instanceAt = index => Object.create(instanceAt(index));
  }

  test('JSON images: scalar edits and native list reorders preserve unchanged pictures', async () => {
    const entries = ['a', 'b'].map(id => model('Row', {
      id: field('string', id), score: field('number', 0), photo: field('image', null),
    }));
    const x = setup(entries);
    useNativeAliases(x.rows);
    let requests = 0;
    x.context.fetch = async () => {requests++; return bytesResponse();};
    x.fontRuntime.decodeImage = async () => ({});
    const items = entries.map(entry => ({id: entry.string('id').value, score: 0, photo: `https://media.test/${entry.string('id').value}.png`}));
    x.apply(items); await flushAsync();
    const pictures = entries.map(entry => entry.image('photo').value);
    x.apply(items.map((item, i) => ({...item, score: i + 1}))); await flushAsync();
    x.rows.rows.reverse(); // An authored Rive sort can reorder the native list.
    x.apply([...items].reverse().map(item => ({...item, score: 5}))); await flushAsync();
    assert.equal(requests, 2);
    entries.forEach((entry, i) => assert.equal(entry.image('photo').value, pictures[i]));
    assert.equal(entries[0].number('score').value, 5);
    assert.equal(entries[1].number('score').value, 5);
  });

  test('JSON images: nested native aliases retain image state while edited siblings update', async () => {
    const profile = model('Profile', {photo: field('image', null), title: field('string', '')});
    let child = profile;
    const entry = model('Row', {id: field('string', 'a'), profile: {type: 'viewModel', instance: profile}});
    entry.viewModel = key => key === 'profile' ? Object.create(child) : null;
    const x = setup([entry]);
    let requests = 0;
    x.context.fetch = async () => {requests++; return bytesResponse();};
    x.fontRuntime.decodeImage = async () => ({});
    x.apply([{id: 'a', profile: {title: 'first', photo: 'https://media.test/a.png'}}]); await flushAsync();
    const picture = profile.image('photo').value;
    x.apply([{id: 'a', profile: {title: 'second', photo: 'https://media.test/a.png'}}]); await flushAsync();
    assert.equal(requests, 1);
    assert.equal(profile.image('photo').value, picture);
    assert.equal(profile.string('title').value, 'second');
    child = model('Profile', {photo: field('image', null), title: field('string', '')});
    x.apply([{id: 'a', profile: {title: 'replacement', photo: 'https://media.test/a.png'}}]); await flushAsync();
    assert.equal(requests, 2);
    assert.ok(child.image('photo').value);
    assert.equal(child.string('title').value, 'replacement');
  });

  test('JSON images: repeated table edits share pending loads and newer selections win', async () => {
    const entry = model('Row', {id: field('string', 'a'), score: field('number', 0), photo: field('image', null)});
    const x = setup([entry]), first = deferred(), second = deferred();
    let requests = 0;
    x.context.fetch = url => {requests++; return url.endsWith('a.png') ? first.promise : second.promise;};
    x.fontRuntime.decodeImage = async bytes => ({id: bytes[0]});
    x.apply([{id: 'a', score: 0, photo: 'https://media.test/a.png'}]);
    x.apply([{id: 'a', score: 1, photo: 'https://media.test/a.png'}]);
    x.apply([{id: 'a', score: 2, photo: 'https://media.test/b.png'}]);
    second.resolve(bytesResponse([2])); await flushAsync();
    first.resolve(bytesResponse([1])); await flushAsync();
    assert.equal(requests, 2);
    assert.equal(entry.image('photo').value.id, 2);
  });

  test('JSON images: matching row IDs in separate lists do not share previous-image history', async () => {
    let triggers = 0;
    const entries = [0, 1].map(() => model('Row', {id: field('string', 'same'), photo: field('image', null),
      photoUpdate__: {type: 'trigger', accessor: {trigger() {triggers++;}}}}));
    const x = setup(entries);
    x.context.fetch = async () => bytesResponse();
    x.fontRuntime.decodeImage = async () => ({});
    x.api.applyImageProperty(entries[0], 'photo', 'https://media.test/a.png', {id: 'same'}); await flushAsync();
    x.api.applyImageProperty(entries[1], 'photo', 'https://media.test/b.png', {id: 'same'}); await flushAsync();
    assert.ok(entries[1].image('photo').value);
    assert.equal(triggers, 0);
    assert.equal(x.plays.length, 2);
  });

  test('JSON images: reselecting the applied URL cancels a pending replacement', async () => {
    const entry = model('Row', {photo: field('image', null)}), x = setup([entry]), gate = deferred();
    x.context.fetch = async () => bytesResponse([1]);
    x.fontRuntime.decodeImage = async bytes => ({id: bytes[0]});
    await x.api.applyImageProperty(entry, 'photo', 'https://media.test/a.png');
    const original = entry.image('photo').value;
    x.context.fetch = () => gate.promise;
    const pending = x.api.applyImageProperty(entry, 'photo', 'https://media.test/b.png');
    await x.api.applyImageProperty(entry, 'photo', 'https://media.test/a.png');
    gate.resolve(bytesResponse([2])); await pending;
    assert.equal(entry.image('photo').value, original);
    assert.equal(x.plays.length, 1);
  });

  test('JSON images: failures preserve the picture, warn and allow a retry', async () => {
    const authored = {}, entry = model('Row', {photo: field('image', authored)}), x = setup([entry]);
    x.context.fetch = async () => ({ok: false, status: 404});
    await x.api.applyImageProperty(entry, 'photo', 'https://media.test/a.png');
    assert.equal(entry.image('photo').value, authored);
    assert.equal(x.warnings.length, 1);
    x.context.fetch = async () => bytesResponse();
    const decoded = {}; x.fontRuntime.decodeImage = async () => decoded;
    await x.api.applyImageProperty(entry, 'photo', 'https://media.test/a.png');
    assert.equal(entry.image('photo').value, decoded);
  });

  test('JSON images: an old runtime cannot receive a late image assignment', async () => {
    const entry = model('Row', {photo: field('image', null)}), x = setup([entry]), gate = deferred();
    x.context.fetch = () => gate.promise;
    x.fontRuntime.decodeImage = async () => ({});
    const pending = x.api.applyImageProperty(entry, 'photo', 'https://media.test/a.png');
    x.api.widgetState.r = {};
    gate.resolve(bytesResponse()); await pending;
    assert.equal(entry.image('photo').value, null);
    assert.equal(x.plays.length, 0);
  });
});

describe('Controls and property catalog', () => {
  const cases = [
    ['string', field('string', '0012'), 'text', '0012'],
    ['number', field('number', 12.5), 'number', 12.5],
    ['boolean', field('boolean', false), 'checkbox', false],
    ['image', field('image', {}), 'imageframe', {url: '', zoom: 1, offsetX: 0, offsetY: 0, repeat: false, flipX: false, flipY: false, mode: 'cover'}],
    ['font', field('font', {}), 'metricfont', {fontData: {family: 'Inter', weight: '400', style: 'normal', subset: 'auto'}}],
    ['color', field('color', 0x80123456), 'color', {r: 18, g: 52, b: 86, a: 128 / 255}],
    ['trigger', {type: 'trigger', accessor: {trigger() {}}}, 'button', ''],
    ['enum', {type: 'enum', accessor: {value: 'Timer', values: ['Clock', 'Timer']}}, 'selection', '1'],
    ['enumType', {type: 'enumType', accessor: {value: 'Clock', values: ['Clock', 'Timer']}}, 'selection', '0'],
  ];
  for (const [kind, property, expectedType, expectedDefault] of cases) {
    test(`controls: ${kind} publishes the correct Singular type and authored default`, () => {
      const x = setupViewModels(model('Main', {value: property}));
      x.api.generateUIModel();
      const control = x.publications[0].fields[0];
      assert.equal(control.id, 'value');
      assert.equal(control.type, expectedType); assert.deepEqual(plain(control.defaultValue), expectedDefault);
      if (kind === 'number') assert.equal(control.step, '0.1');
      if (kind.startsWith('enum')) assert.deepEqual(plain(control.selections), [{id: '0', title: 'Clock'}, {id: '1', title: 'Timer'}]);
    });
  }

  test('controls: list defaults serialize public row values and retain the inferred row model', () => {
    const rows = list([row({score: 3.5})]), x = setupViewModels(model('Main', {rows: {type: 'list', accessor: rows}}));
    x.api.generateUIModel();
    const control = x.publications[0].fields[0], saved = JSON.parse(control.defaultValue);
    assert.equal(control.type, 'json'); assert.equal(control.width, '350'); assert.equal(control.height, '200');
    assert.equal(saved[0].score, 3.5); assert.equal(saved[0].title, 'authored');
    assert.equal(saved[0].size__, undefined); assert.equal(saved[0]._vm, undefined);
    assert.equal(x.discovered.props.rows.itemVMName, 'Row');
  });

  test('controls: empty lists have valid empty JSON instead of null or a blank field', () => {
    const x = setupViewModels(model('Main', {rows: {type: 'list', accessor: list([])}}));
    x.api.generateUIModel(); assert.equal(x.publications[0].fields[0].defaultValue, '[]');
  });

  test('controls: artboard property choices exclude the current artboard and retain file indices', () => {
    const x = setupViewModels(model('Main', {slot: field('artboard', 'Third')})), released = [];
    x.api.widgetState.artboardName = 'Main';
    const names = ['First', 'Main', 'Third'];
    x.runtime.file = {artboardCount: () => 3, artboardByIndex: i => ({name: () => names[i], delete() {released.push(i);}}),
      defaultArtboard: () => ({name: 'First', delete() {released.push('default');}})};
    x.api.generateUIModel();
    const ui = x.publications[0], slot = ui.fields.find(field => field.id === 'slot');
    assert.deepEqual(plain(slot.selections), [{id: '0', title: 'First'}, {id: '2', title: 'Third'}]);
    assert.equal(slot.defaultValue, '2');
    assert.equal(ui.fields.find(field => field.id === 'riveartboard').defaultValue, '1');
    assert.deepEqual(released, [0, 1, 2, 'default']);
  });

  test('controls: referenced assets use plain names and retain saved values and types', () => {
    const x = setupViewModels(model('Main', {}), {}, {
      referencedAudioAssets: {IntroSound: {fieldId: 'IntroSound', assetName: 'Intro Sound.wav'}},
      audioAssetUrls: {IntroSound: 'https://media.test/intro.wav'},
    });
    x.api.generateUIModel(); const ui = x.publications[0];
    assert.deepEqual(plain(ui.fields), [
      {id: 'IntroSound', type: 'audio', title: 'Intro Sound', defaultValue: 'https://media.test/intro.wav'},
    ]);
    assert.deepEqual(plain(ui.groups.map(group => group.title)), ['Audio']);
    assert.ok(ui.groups.every(group => !group.toolTip.includes('Composition Scripting')));
  });

  test('controls: nested group titles show their complete hierarchy and tooltips show real scripting IDs', () => {
    const scoreboard = model('Scoreboard', {inOut: field('boolean', false)});
    const child = model('Live', {title: field('string', ''), propertyOfScoreboard: {type: 'viewModel', instance: scoreboard}});
    const main = model('Main', {score: field('number', 0), propertyOfLive: {type: 'viewModel', instance: child}});
    const x = setupViewModels(main, {Theme: model('Theme', {color1: field('color', 0xff000000)})});
    x.api.generateUIModel(); const groups = x.publications[0].groups;
    assert.deepEqual(plain(groups.map(group => group.title)), [
      'Theme', 'Main', 'propertyOfLive : Live', 'propertyOfLive : Live → propertyOfScoreboard : Scoreboard',
    ]);
    assert.equal(groups[0].toolTip, 'Properties of "Theme" Global View Model.\nWhen targeted via Composition Scripting, all properties must use the "Theme" prefix.\nExample: "Themecolor1"');
    assert.equal(groups[1].toolTip, 'Properties of "Main".\nWhen targeted via Composition Scripting, use each property\'s exact field ID.\nExample: "score"');
    assert.equal(groups[3].toolTip, 'Properties of "propertyOfScoreboard" nested View Model within "Live" View Model.\nWhen targeted via Composition Scripting, all properties must use the "propertyOfLivepropertyOfScoreboard" prefix.\nExample: "propertyOfLivepropertyOfScoreboardinOut"');
    const fields = new Set(x.publications[0].fields.map(field => field.id));
    assert.equal(new Set(groups.map(group => group.id)).size, groups.length);
    for (const group of groups) {
      assert.ok(group.childIds.every(id => fields.has(id)));
      const lines = group.toolTip.split('\n');
      assert.ok(lines.slice(0, -1).every(line => line.endsWith('.')));
      assert.ok(lines.at(-1).startsWith('Example: "') && lines.at(-1).endsWith('"'));
    }
  });

  test('controls: static configuration IDs and layout choices agree with runtime routing', () => {
    const config = JSON.parse(fs.readFileSync(new URL('../RiveLink/source/widget_ui_config.json', import.meta.url), 'utf8')).model;
    const x = setupViewModels(model('Main', {}));
    assert.deepEqual(config.fields.map(field => field.id), ['rive_file_url', 'rive_layout', 'rive_renderer', 'show_fps']);
    const layouts = config.fields.find(field => field.id === 'rive_layout').selections;
    assert.deepEqual(layouts.map(value => value.id), ['0', '1', '2', '3', '4', '5', '6', '7']);
    assert.deepEqual(layouts.map(value => value.title.replaceAll(' ', '')), [...x.api.widgetState.layoutOptions]);
    assert.equal(config.groups[0].toolTip, 'Configure Rive file source, layout and renderer.');
    assert.ok(!config.groups[0].toolTip.includes('Composition Scripting'));
  });

  test('enums: direct controls accept selection IDs and ignore out-of-range values', async () => {
    const mode = {type: 'enumType', accessor: {value: 'Clock', values: ['Clock', 'Timer']}};
    const x = setupViewModels(model('Main', {mode}));
    await x.callbacks.onValue({mode: '1'}); assert.equal(mode.accessor.value, 'Timer');
    for (const value of [-1, 2, '', 'unknown', null]) {
      await x.callbacks.onValue({mode: value}); assert.equal(mode.accessor.value, 'Timer');
    }
    await x.callbacks.onValue({mode: '0'}); assert.equal(mode.accessor.value, 'Clock');
  });

  test('colors: hex RGB, hex RGBA and Singular objects produce the expected Rive channels', async () => {
    const writes = [], x = setupViewModels(model('Main', {color: {type: 'color', accessor: {value: 0, rgba: (...args) => writes.push(args)}}}));
    for (const value of ['#123456', '#12345680', {r: 12.2, g: 34.8, b: 56, a: 0.5}, {r: 1, g: 2, b: 3}]) await x.callbacks.onValue({color: value});
    assert.deepEqual(writes, [[18, 52, 86, 255], [18, 52, 86, 128], [12, 35, 56, 128], [1, 2, 3, 255]]);
  });

  test('property errors: one invalid boolean cannot prevent a valid sibling update', async () => {
    const main = model('Main', {enabled: field('boolean', true), score: field('number', 1)}), x = setupViewModels(main);
    await x.callbacks.onValue({enabled: 'maybe', score: '12.5'});
    assert.equal(main.boolean('enabled').value, true); assert.equal(main.number('score').value, 12.5);
    assert.equal(x.warnings.length, 1); assert.equal(x.warnings[0][1].id, 'enabled');
  });

  test('artboard properties: selection IDs load and assign the selected file artboard', async () => {
    const slot = field('artboard', 'old'), x = setupViewModels(model('Main', {slot})), loaded = [], selected = {};
    x.api.widgetState.fileUrl = 'https://files.test/a.riv';
    x.runtime.file = {artboardCount: () => 3, artboardByIndex: index => ({name: ['Main', 'Card', 'Badge'][index]})};
    x.fontRuntime.RiveFile = class {
      constructor(config) {this.config = config;}
      init() {loaded.push(this.config.src); this.config.onLoad();}
      getArtboard(name) {assert.equal(name, 'Badge'); return selected;}
    };
    await x.callbacks.onValue({slot: '2'});
    assert.equal(slot.accessor.value, selected); assert.deepEqual(loaded, ['https://files.test/a.riv']);
    await x.callbacks.onValue({slot: '999'});
    assert.equal(slot.accessor.value, selected); assert.equal(loaded.length, 1);
  });

  test('font grouping: Main, nested and global font properties stay in their owning VM; audio assets have their own group', () => {
    const child = model('Live', {font1: field('font', null)});
    const main = model('Main', {font1: field('font', null), propertyOfLive: {type: 'viewModel', instance: child}});
    const x = setupViewModels(main, {Theme: model('Theme', {font1: field('font', null)})}, {
      referencedAudioAssets: {Track: {fieldId: 'Track', assetName: 'Track.wav'}},
    });
    x.api.generateUIModel();
    const groups = x.publications[0].groups;
    assert.deepEqual(plain(groups.map(group => ({title: group.title, fields: group.childIds}))), [
      {title: 'Theme', fields: ['Themefont1']},
      {title: 'Main', fields: ['font1']},
      {title: 'propertyOfLive : Live', fields: ['propertyOfLivefont1']},
      {title: 'Audio', fields: ['Track']},
    ]);
    assert.equal(groups[0].toolTip, 'Properties of "Theme" Global View Model.\nWhen targeted via Composition Scripting, all properties must use the "Theme" prefix.\nExample: "Themefont1"');
    assert.equal(groups[1].toolTip, 'Properties of "Main".\nWhen targeted via Composition Scripting, use each property\'s exact field ID.\nExample: "font1"');
    assert.equal(groups[2].toolTip, 'Properties of "propertyOfLive" nested View Model within "Main" View Model.\nWhen targeted via Composition Scripting, all properties must use the "propertyOfLive" prefix.\nExample: "propertyOfLivefont1"');
    assert.equal(groups[3].toolTip, 'Audio overrides for referenced audio assets in the Rive file.');
  });

  test('font grouping: fonts and other nested properties share the property path prefix', () => {
    const child = model('Live', {title: field('string', ''), font1: field('font', null)});
    const x = setupViewModels(model('Main', {propertyOfLive: {type: 'viewModel', instance: child}}));
    x.api.generateUIModel();
    const group = x.publications[0].groups[0];
    assert.deepEqual(plain(group.childIds), ['propertyOfLivetitle', 'propertyOfLivefont1']);
    assert.ok(group.toolTip.includes('all properties must use the "propertyOfLive" prefix'));
    assert.ok(group.toolTip.endsWith('Example: "propertyOfLivetitle"'));
  });

  test('property catalog logs exact published IDs and types after UI generation, including nested/global fonts and assets', () => {
    const nested = model('Live', {titleFont: field('font', null)});
    const main = model('Main', {score: field('number', 1), titleFont: field('font', null),
      propertyOfLive: {type: 'viewModel', instance: nested}, private__: field('number', 99)});
    const x = setupViewModels(main, {Theme: model('Theme', {titleFont: field('font', null)})}, {
      referencedAudioAssets: {IntroSound: {fieldId: 'IntroSound', assetName: 'Intro Sound.wav'}},
    });
    const originalTable = x.context.console.table;
    x.context.console.table = (...args) => {
      assert.equal(x.publications.length, 1, 'The dynamic UI must be published before the catalog');
      originalTable(...args);
    };
    x.api.generateUIModel();
    assert.deepEqual(x.consoleOutput.map(entry => entry.method), ['groupCollapsed', 'table', 'groupEnd']);
    const rows = plain(x.consoleOutput[1].args[0]);
    const config = JSON.parse(fs.readFileSync(new URL('../RiveLink/source/widget_ui_config.json', import.meta.url), 'utf8')).model;
    assert.deepEqual(rows.map(row => row['Field ID']), [...config.fields, ...plain(x.publications[0].fields)].map(field => field.id));
    assert.deepEqual(rows.find(row => row['Field ID'] === 'propertyOfLivetitleFont'), {
      'Field ID': 'propertyOfLivetitleFont', 'Rive type': 'font', 'Singular control': 'metricfont',
      Scope: 'Nested', 'View Model': 'Main', 'Property / asset': 'propertyOfLive/titleFont',
    });
    assert.equal(rows.find(row => row['Field ID'] === 'ThemetitleFont').Scope, 'Global');
    assert.equal(rows.find(row => row['Field ID'] === 'ThemetitleFont')['View Model'], 'Theme');
    assert.equal(rows.find(row => row['Field ID'] === 'IntroSound')['Rive type'], 'audio');
    assert.ok(!rows.some(row => row['Property / asset'].includes('private')));
  });

  test('property catalog stays quiet for unchanged inventories and value updates, then refreshes for context or asset changes', async () => {
    const x = setupViewModels(model('Main', {score: field('number', 1)}));
    x.api.widgetState.artboardName = 'Main';
    x.api.generateUIModel();
    await x.callbacks.onValue({score: '12.5'});
    x.api.generateUIModel();
    assert.equal(x.consoleOutput.filter(entry => entry.method === 'table').length, 1);
    x.api.widgetState.referencedAudioAssets.Track = {fieldId: 'Track', assetName: 'Track.wav'};
    x.api.generateUIModel();
    assert.equal(x.consoleOutput.filter(entry => entry.method === 'table').length, 2);
    x.api.widgetState.artboardName = 'Second';
    x.api.generateUIModel();
    assert.equal(x.consoleOutput.filter(entry => entry.method === 'table').length, 3);
    assert.ok(x.consoleOutput.filter(entry => entry.method === 'groupCollapsed').at(-1).args[0].includes('Second'));
  });

  test('property catalog handles an empty dynamic UI and consoles without table/group support', () => {
    const x = setupViewModels(model('Main', {}));
    delete x.context.console.table;
    delete x.context.console.groupCollapsed;
    delete x.context.console.groupEnd;
    x.api.generateUIModel();
    assert.equal(x.publications.length, 1);
    const rows = plain(x.consoleOutput.find(entry => entry.method === 'log').args[1]);
    assert.equal(rows.length, 4);
    assert.ok(rows.every(row => row.Scope === 'Widget'));
  });
});

describe('Numeric IDs and font styles', () => {
  test('numeric IDs reserve natural suffixes and stay stable when properties are reordered', () => {
    const fields = [['main Text', field('string', '')], ['main-Text', field('string', '')],
      ['main.Text', field('string', '')], ['mainText2', field('string', '')], ['main text', field('string', '')]];
    const first = setupViewModels(model('Main', Object.fromEntries(fields)));
    const reversed = setupViewModels(model('Main', Object.fromEntries([...fields].reverse())));
    const ids = x => Object.fromEntries(Object.entries(x.discovered.props).map(([path, prop]) => [path, prop.fieldId]));
    assert.deepEqual(ids(first), {'main Text': 'mainText', 'main-Text': 'mainText3',
      'main.Text': 'mainText4', mainText2: 'mainText2', 'main text': 'maintext'});
    assert.deepEqual(ids(reversed), ids(first));
    first.api.updateDynamicProperties({mainText: 'first', mainText3: 'second', mainText4: 'third', mainText2: 'natural'});
    for (const [path, value] of [['main Text', 'first'], ['main-Text', 'second'], ['main.Text', 'third'], ['mainText2', 'natural']]) {
      assert.equal(first.runtime.viewModelInstance.string(path).value, value);
    }
  });

  test('numeric IDs keep nested/global fonts and audio reservations independently addressable', async () => {
    const nested = model('Child', {Font: field('font', null)});
    const main = model('Main', {themeFont: field('font', null), childFont: field('font', null),
      child: {type: 'viewModel', instance: nested}, Track: field('string', '')});
    const global = model('Theme', {Font: field('font', null)});
    const x = setupViewModels(main, {theme: global}, {
      referencedAudioAssets: {Track: {fieldId: 'Track', assetName: 'Track.wav', asset: {}}},
    });
    assert.equal(x.discovered.props.themeFont.fieldId, 'themeFont');
    assert.equal(x.discovered.props['global:theme:Font'].fieldId, 'themeFont2');
    assert.equal(x.discovered.props['child/Font'].fieldId, 'childFont');
    assert.equal(x.discovered.props.childFont.fieldId, 'childFont2');
    assert.equal(x.discovered.props.Track.fieldId, 'Track2');
    const applied = [];
    x.fontRuntime.decodeFont = async bytes => {const font = {id: bytes[0], unref() {}}; applied.push(font); return font;};
    x.api.fontBytesCache.set('Example|400|normal|auto', Promise.resolve(Uint8Array.of(1)));
    await x.callbacks.onValue({themeFont2: {fontData: {family: 'Example'}}, Track2: 'text'});
    assert.equal(global.font('Font').value, applied[0]);
    assert.equal(main.font('themeFont').value, null);
    assert.equal(main.string('Track').value, 'text');
    assert.equal(x.api.widgetState.audioAssetUrls.Track, undefined);
  });

  for (const [weight, style, variant] of [['400', 'normal', 'regular'], ['400', 'italic', 'italic'],
    ['700', 'normal', '700'], ['700', 'italic', '700italic']]) {
    test(`fonts: Montserrat ${weight} ${style} requests its actual API variant`, async () => {
      const x = createHarness(), requested = [];
      x.context.fetch = async url => {
        requested.push(url);
        return url.includes('googleapis.com')
          ? {ok: true, json: async () => ({items: [{files: Object.fromEntries(
            ['regular', 'italic', '700', '700italic'].map(key => [key, `http://fonts.test/${key}.ttf`]))}]})}
          : bytesResponse();
      };
      await x.api.resolveFontBytes({family: 'Montserrat', weight, style});
      assert.equal(requested[1], `https://fonts.test/${variant}.ttf`);
    });
  }

  test('fonts: italic-only updates reload the font, normal/italic caches are separate, and UI retains style', async () => {
    const main = model('Main', {font: field('font', null)}), x = setupViewModels(main), requested = [];
    const fonts = [];
    x.context.fetch = async url => {
      requested.push(url);
      return url.includes('googleapis.com')
        ? {ok: true, json: async () => ({items: [{files: {regular: 'https://fonts.test/normal.ttf', italic: 'https://fonts.test/italic.ttf'}}]})}
        : bytesResponse([url.includes('italic') ? 2 : 1]);
    };
    x.fontRuntime.decodeFont = async bytes => {const font = {id: bytes[0], unref() {}}; fonts.push(font); return font;};
    const update = style => x.callbacks.onValue({font: {fontData: {family: 'Montserrat', weight: 400, style}}});
    await update('normal'); assert.equal(main.font('font').value.id, 1);
    await update('italic'); assert.equal(main.font('font').value.id, 2);
    x.api.generateUIModel();
    assert.deepEqual(plain(x.publications[0].fields[0].defaultValue.fontData),
      {family: 'Montserrat', weight: '400', style: 'italic', subset: 'auto'});
    await update('italic'); assert.equal(fonts.length, 2);
    await update(' ITALIC '); assert.equal(fonts.length, 2);
    await update('normal'); assert.equal(main.font('font').value.id, 1);
    assert.equal(requested.filter(url => url.startsWith('https://fonts.test/')).length, 2);
    assert.deepEqual([...x.api.fontBytesCache.keys()].sort(), ['Montserrat|400|italic|auto', 'Montserrat|400|normal|auto']);
  });

  for (const [weight, suffix] of [['400', 'Italic'], ['700', 'BoldItalic']]) {
    test(`fonts: GitHub fallback requests ${suffix} instead of an upright font`, async () => {
      const x = createHarness(), requests = [];
      x.context.fetch = async url => {requests.push(url); return url.endsWith(`/static/Example-${suffix}.ttf`) ? bytesResponse([7]) : {ok: false};};
      assert.deepEqual([...await x.api.resolveFontBytes({family: 'Example', weight, style: 'italic'})], [7]);
      assert.ok(requests.some(url => url.endsWith(`/Example-${suffix}.ttf`)));
      assert.ok(!requests.some(url => /-(Regular|Bold)\.ttf$/.test(url)));
    });
  }

  test('fonts: unavailable italic preserves the current font and reports the failed selection', async () => {
    const authored = {}, main = model('Main', {font: field('font', authored)}), x = setupViewModels(main);
    const requests = [];
    x.context.fetch = async url => {
      requests.push(url);
      return url.includes('googleapis.com')
        ? {ok: true, json: async () => ({items: [{files: {regular: 'https://fonts.test/normal.ttf',
          700: 'https://fonts.test/bold.ttf', italic: 'https://fonts.test/400italic.ttf'}}]})}
        : {ok: false};
    };
    await x.callbacks.onValue({font: {fontData: {family: 'Missing', weight: 700, style: 'italic'}}});
    assert.equal(main.font('font').value, authored);
    assert.equal(x.api.fontBytesCache.size, 0);
    assert.equal(x.warnings.length, 1);
    assert.equal(x.warnings[0][1].style, 'italic');
    assert.ok(!requests.some(url => url.startsWith('https://fonts.test/') || url.endsWith('/inter.ttf')));
  });

  test('fonts: a late normal font cannot overwrite a newer italic selection of the same family', async () => {
    const main = model('Main', {font: field('font', null)}), x = setupViewModels(main);
    const normal = deferred(), italic = deferred(), released = [];
    x.api.fontBytesCache.set('Montserrat|400|normal|auto', Promise.resolve(Uint8Array.of(1)));
    x.api.fontBytesCache.set('Montserrat|400|italic|auto', Promise.resolve(Uint8Array.of(2)));
    x.fontRuntime.decodeFont = bytes => bytes[0] === 1 ? normal.promise : italic.promise;
    const first = x.callbacks.onValue({font: {fontData: {family: 'Montserrat', style: 'normal'}}});
    await flushAsync();
    const second = x.callbacks.onValue({font: {fontData: {family: 'Montserrat', style: 'italic'}}});
    await flushAsync();
    const italicFont = {unref() {released.push('italic');}};
    italic.resolve(italicFont); await second;
    normal.resolve({unref() {released.push('normal');}}); await first;
    assert.equal(main.font('font').value, italicFont);
    assert.deepEqual(released, ['italic', 'normal']);
  });
});

describe('JSON value rules', () => {
  test('JSON rules: omitted fields retain authored values, zero/false/empty values still apply', () => {
    const x = setup();
    x.apply([{score: 0, visible: false, title: ''}]);
    const first = x.rows.instanceAt(0);
    assert.equal(first.number('score').value, 0); assert.equal(first.boolean('visible').value, false);
    assert.equal(first.string('title').value, ''); assert.equal(first.string('subtitle').value, 'subtitle');
  });

  test('JSON rules: numeric-looking text and unknown properties are never guessed into numbers', () => {
    const x = setup();
    const incoming = [{score: '12.5', title: '3.0', subtitle: '0012', extra: '2.5', _metadata: '007'}];
    const result = x.apply(incoming);
    assert.deepEqual(plain(result), [{score: 12.5, title: '3.0', subtitle: '0012', extra: '2.5', _metadata: '007'}]);
    assert.equal(x.rows.instanceAt(0).string('title').value, '3.0');
    assert.equal(incoming[0].score, '12.5');
  });

  test('JSON rules: strings accept scalar text, but null/objects/arrays preserve the previous value', () => {
    const x = setup();
    for (const [input, expected] of [[false, 'false'], [0, '0'], [12.5, '12.5'], ['0012', '0012']]) {
      x.apply([{title: input}]); assert.equal(x.rows.instanceAt(0).string('title').value, expected);
    }
    for (const input of [null, {}, [], Infinity]) {
      x.apply([{title: input}]); assert.equal(x.rows.instanceAt(0).string('title').value, '0012');
    }
    assert.equal(x.warnings.length, 4);
  });

  test('JSON rules: all supported boolean transports work without JavaScript truthiness', () => {
    const x = setup();
    for (const [input, expected] of [[true, true], [false, false], [1, true], [0, false], [' TRUE ', true], ['False', false], ['1', true], ['0', false]]) {
      x.apply([{visible: input}]); assert.equal(x.rows.instanceAt(0).boolean('visible').value, expected);
    }
    assert.equal(x.warnings.length, 0);
  });

  test('JSON rules: overflow and underflow obey finite-number conversion without partial parsing', () => {
    const x = setup();
    for (const [input, expected] of [['1e309', 0], ['-1e309', 0], ['1e-400', 0], ['+3.125e2', 312.5], ['12.5px', 0], ['12 5', 0]]) {
      const result = x.apply([{score: input}]);
      assert.equal(result[0].score, expected); assert.equal(x.rows.instanceAt(0).number('score').value, expected);
    }
  });

  test('JSON rules: leading underscore metadata and internal nested slots cannot write live values', () => {
    const nested = model('Nested', {size__: field('number', 24), score: field('number', 1)});
    const entry = model('Row', {_private: field('string', 'authored'), profile: {type: 'viewModel', instance: nested}}), x = setup([entry]);
    x.apply([{_private: 'attempted overwrite', profile: {size__: '0', score: '2.5'}}]);
    assert.equal(entry.string('_private').value, 'authored');
    assert.equal(nested.number('size__').value, 24); assert.equal(nested.number('score').value, 2.5);
  });

  test('JSON rules: rejected nested values report their exact path and keep good sibling fields', () => {
    const profile = model('Profile', {enabled: field('boolean', true), score: field('number', 1)});
    const entry = model('Row', {profile: {type: 'viewModel', instance: profile}, title: field('string', 'old')}), x = setup([entry]);
    x.apply([{profile: {enabled: 'invalid', score: '4.5'}, title: 'new'}]);
    assert.equal(profile.boolean('enabled').value, true); assert.equal(profile.number('score').value, 4.5);
    assert.equal(entry.string('title').value, 'new');
    assert.equal(x.warnings[0][1].properties[0].path, 'rows/0/profile/enabled');
    assert.equal(x.warnings[0][1].properties[0].expected, 'boolean');
  });

  test('JSON enums: names win over numeric indices; invalid and fractional options leave the current value', () => {
    const mode = {type: 'enumType', accessor: {value: '0', values: ['1', '0', 'Timer']}};
    const entry = model('Row', {mode}), x = setup([entry]);
    x.apply([{mode: '1'}]); assert.equal(mode.accessor.value, '1');
    x.apply([{mode: 2}]); assert.equal(mode.accessor.value, 'Timer');
    for (const value of [-1, 3, 0.5, '2x', null]) {
      x.apply([{mode: value}]); assert.equal(mode.accessor.value, 'Timer');
    }
    assert.equal(x.warnings.length, 5);
  });

  test('JSON wrappers: a declared array-valued row property must not be mistaken for an outer table wrapper', () => {
    const entry = model('Row', {children: {type: 'list', accessor: list([])}}), x = setup([entry], 'ParentRow');
    x.definitions.set('ParentRow', {properties: entry.properties});
    const payload = {children: []};
    assert.equal(x.apply(payload), payload); assert.equal(x.rows.length, 1);
    assert.equal(x.rows.instanceAt(0), entry); assert.equal(x.rows.removed, 0);
  });

  test('lists: writes keep logical row identity even if a Rive sort reorders the list mid-update', () => {
    const a = row({id: 'a'}), b = row({id: 'b'}), x = setup([a, b]);
    const number = a.number('score'); let value = number.value;
    Object.defineProperty(number, 'value', {get: () => value, set(next) {value = next; x.rows.swap(0, 1);}});
    x.apply([{id: 'a', score: 9, title: 'A'}, {id: 'b', score: 3, title: 'B'}]);
    assert.equal(a.string('title').value, 'A'); assert.equal(a.number('score').value, 9);
    assert.equal(b.string('title').value, 'B'); assert.equal(b.number('score').value, 3);
  });

  test('lists: deleting a keyed row after a runtime sort removes the intended row', () => {
    const a = row({id: 'a'}), b = row({id: 'b'}), c = row({id: 'c'}), x = setup([a, b, c]);
    x.apply([{id: 'a'}, {id: 'b'}, {id: 'c'}]); x.rows.rows.reverse();
    x.apply([{id: 'a'}, {id: 'c'}]);
    assert.deepEqual(x.rows.rows, [a, c]); assert.equal(x.rows.rows.includes(b), false);
  });

  test('lists: duplicate row keys preserve row count and distinct instances', () => {
    const a = row({id: 'same'}), b = row({id: 'same'}), x = setup([a, b]);
    x.apply([{id: 'same', title: 'one'}, {id: 'same', title: 'two'}]);
    assert.equal(x.rows.length, 2); assert.notEqual(x.rows.instanceAt(0), x.rows.instanceAt(1));
    assert.equal(a.string('title').value, 'one'); assert.equal(b.string('title').value, 'two');
  });

  test('lists: name is the stable key when both name and ID are supplied', () => {
    const a = model('Row', {name: field('string', 'A'), id: field('string', 'same'), title: field('string', '')});
    const b = model('Row', {name: field('string', 'B'), id: field('string', 'same'), title: field('string', '')}), x = setup([a, b]);
    x.apply([{name: 'A', id: 'same'}, {name: 'B', id: 'same'}]);
    x.apply([{name: 'B', id: 'changed', title: 'second'}, {name: 'A', id: 'same', title: 'first'}]);
    assert.equal(x.rows.instanceAt(0), b); assert.equal(x.rows.instanceAt(1), a);
    assert.equal(b.string('title').value, 'second');
  });

  test('lists: failed model replacement retains the original row and identical JSON remains retryable', () => {
    const original = row(), x = setup([original]);
    x.definitions.set('Other', {defaultInstance: () => row({}, 'Other'), properties: original.properties});
    const payload = [{_vm: 'Other', title: 'new'}];
    x.rows.failAdd = true; x.apply(payload);
    assert.equal(x.rows.instanceAt(0), original); assert.equal(x.prop._lastListData, undefined);
    x.rows.failAdd = false; x.apply(payload);
    assert.equal(x.rows.length, 1); assert.equal(x.rows.instanceAt(0).viewModelName, 'Other');
    assert.equal(x.rows.instanceAt(0).string('title').value, 'new');
  });

  test('JSON controls: empty table wrapper clears rows and repeated payloads do not restart playback', async () => {
    const rows = list([row()]), x = setupViewModels(model('Main', {rows: {type: 'list', accessor: rows}}));
    await x.callbacks.onValue({rows: '{"arbitraryTableId":[]}'});
    assert.equal(rows.length, 0); assert.equal(x.plays.length, 1);
    await x.callbacks.onValue({rows: '{"arbitraryTableId":[]}'});
    assert.equal(x.plays.length, 1); assert.equal(x.publications.length, 0);
  });

  test('JSON rules: frozen caller data is accepted without mutation at any nested level', () => {
    const profile = model('Profile', {score: field('number', 1)}), x = setup([model('Row', {profile: {type: 'viewModel', instance: profile}})]);
    const payload = Object.freeze([Object.freeze({profile: Object.freeze({score: '12.5'})})]);
    const normalized = x.apply(payload);
    assert.equal(normalized[0].profile.score, 12.5); assert.equal(payload[0].profile.score, '12.5');
    assert.equal(profile.number('score').value, 12.5);
  });
});

describe('JSON and list updates', () => {
  test('global color IDs use Model plus property in the UI, tooltip and runtime updates', async () => {
    const writes = [];
    const global = model('Global', {color1: {type: 'color', accessor: {value: 0xff000000, rgba: (...args) => writes.push(args)}}});
    const main = model('Main', {topicsPosX: field('number', 0)});
    const x = setupViewModels(main, {Global: global});
    let ui;
    x.sdk.setCustomWidgetUI = value => {ui = value;};
    x.api.generateUIModel();
    assert.equal(ui.fields.find(value => value.title === 'color1').id, 'Globalcolor1');
    assert.ok(ui.groups.find(value => value.title === 'Global').toolTip.includes('Example: "Globalcolor1"'));
    await x.api.onSingularValue({Globalcolor1: {r: 12, g: 34, b: 56, a: 1}, topicsPosX: '3.0'});
    assert.deepEqual(writes, [[12, 34, 56, 255]]);
    assert.equal(main.number('topicsPosX').value, 3);
    assert.equal(x.errors.length, 0);
  });

  test('global nested property paths and View Model casing remain distinct', () => {
    const child = model('Scoreboard', {inOut: field('boolean', false)});
    const first = model('Global', {scoreboard: {type: 'viewModel', instance: child}, color1: field('number', 0)});
    const second = model('Theme', {color1: field('number', 0)});
    const x = setupViewModels(model('Main', {}), {Global: first, Theme: second});
    assert.equal(x.discovered.props['global:Global:scoreboard/inOut'].fieldId, 'GlobalscoreboardinOut');
    assert.equal(x.discovered.props['global:Global:color1'].fieldId, 'Globalcolor1');
    assert.equal(x.discovered.props['global:Theme:color1'].fieldId, 'Themecolor1');
    x.api.updateDynamicProperties({GlobalscoreboardinOut: true, Globalcolor1: '12.5', Themecolor1: '25'});
    assert.equal(child.boolean('inOut').value, true);
    assert.equal(first.number('color1').value, 12.5);
    assert.equal(second.number('color1').value, 25);
  });

  test('global fonts with Model plus property IDs still decode and update their bound accessor', async () => {
    const global = model('Global', {titleFont: field('font', null)});
    const x = setupViewModels(model('Main', {}), {Global: global});
    let released = 0;
    const decoded = {unref() {released++;}};
    x.fontRuntime.decodeFont = async bytes => {assert.deepEqual(Array.from(bytes), [1, 2]); return decoded;};
    x.api.fontBytesCache.set('Test Font|400|normal|auto', Promise.resolve(new Uint8Array([1, 2])));
    assert.equal(x.discovered.props['global:Global:titleFont'].fieldId, 'GlobaltitleFont');
    await x.api.onSingularValue({GlobaltitleFont: {fontData: {family: 'Test Font', weight: '400'}}});
    assert.equal(global.font('titleFont').value, decoded);
    assert.equal(x.api.widgetState.metricFontData.GlobaltitleFont.family, 'Test Font');
    assert.equal(x.api.widgetState.pendingInitialValues.GlobaltitleFont, undefined);
    assert.equal(released, 1);
  });

  test('fonts use ordinary root, nested and global paths and update each accessor independently', async () => {
    const child = model('Live', {titleFont: field('font', null)});
    const globalChild = model('Styles', {titleFont: field('font', null)});
    const main = model('Main', {titleFont: field('font', null), propertyOfLive: {type: 'viewModel', instance: child}});
    const theme = model('Theme', {titleFont: field('font', null), styles: {type: 'viewModel', instance: globalChild}});
    const x = setupViewModels(main, {Theme: theme});
    x.api.generateUIModel();
    assert.deepEqual(Array.from(x.publications[0].fields, field => field.id).sort(),
      ['ThemetitleFont', 'ThemestylestitleFont', 'titleFont', 'propertyOfLivetitleFont'].sort());
    const bindings = [
      ['titleFont', main.font('titleFont')], ['propertyOfLivetitleFont', child.font('titleFont')],
      ['ThemetitleFont', theme.font('titleFont')], ['ThemestylestitleFont', globalChild.font('titleFont')],
    ];
    const decoded = bindings.map((_, id) => ({id, unref() {}}));
    x.fontRuntime.decodeFont = async bytes => decoded[bytes[0]];
    for (const [index, [id, accessor]] of bindings.entries()) {
      const family = `Font ${index}`;
      x.api.fontBytesCache.set(`${family}|400|normal|auto`, Promise.resolve(Uint8Array.of(index)));
      await x.callbacks.onValue({[id]: {fontData: {family}}});
      assert.equal(accessor.value, decoded[index]);
      assert.equal(x.api.widgetState.pendingInitialValues[id], undefined);
      bindings.slice(index + 1).forEach(([, untouched]) => assert.equal(untouched.value, null));
    }
  });

  test('ordinary family objects and URL strings are not classified as unregistered font/audio controls', async () => {
    const x = setupViewModels(model('Main', {title: field('string', '')}));
    await x.callbacks.onValue({title: 'https://media.test/title', unknown: {family: 'Unregistered'}});
    assert.equal(x.runtime.viewModelInstance.string('title').value, 'https://media.test/title');
    assert.deepEqual(Object.keys(x.api.widgetState.metricFontData), []);
    assert.deepEqual(Object.keys(x.api.widgetState.audioAssetUrls), []);
    assert.ok(x.api.widgetState.pendingInitialValues.unknown);
  });

  test('properties colliding with audio asset names receive separate IDs and updates', async () => {
    const main = model('Main', {Inter: field('font', null), Music: field('string', 'authored')});
    const x = setupViewModels(main, {}, {
      referencedAudioAssets: {Music: {fieldId: 'Music', assetName: 'Music.wav', asset: {}}},
    });
    const fontId = x.discovered.props.Inter.fieldId, titleId = x.discovered.props.Music.fieldId;
    assert.equal(fontId, 'Inter'); assert.equal(titleId, 'Music2');
    x.api.generateUIModel();
    const ids = x.publications[0].fields.map(field => field.id);
    assert.equal(new Set(ids).size, ids.length);
    const decoded = {unref() {}};
    x.fontRuntime.decodeFont = async () => decoded;
    x.api.fontBytesCache.set('Test|400|normal|auto', Promise.resolve(Uint8Array.of(1)));
    await x.callbacks.onValue({[fontId]: {family: 'Test'}, [titleId]: 'updated'});
    assert.equal(main.font('Inter').value, decoded);
    assert.equal(main.string('Music').value, 'updated');
    assert.equal(x.api.widgetState.audioAssetUrls.Music, undefined);
  });

  test('global font values received before discovery are applied after binding', async () => {
    const global = model('Global', {font: field('font', null)});
    const x = setupViewModels(model('Main', {}), {Global: global});
    const decoded = {unref() {}};
    x.fontRuntime.decodeFont = async () => decoded;
    x.api.fontBytesCache.set('Test Font|400|normal|auto', Promise.resolve(new Uint8Array([1])));
    x.api.widgetState.riveReady = false;
    x.api.widgetState.dataBoundFontProperties = {};
    await x.api.onSingularValue({Globalfont: {fontData: {family: 'Test Font'}}});
    assert.ok(x.api.widgetState.pendingInitialValues.Globalfont);
    x.api.getAllViewModelProperties(x.runtime);
    x.api.widgetState.riveReady = true;
    await x.api.onSingularValue({...x.api.widgetState.pendingInitialValues});
    assert.equal(global.font('font').value, decoded);
    assert.equal(x.api.widgetState.pendingInitialValues.Globalfont, undefined);
  });

  test('font and audio prefixes cannot consume known numeric or list View Model properties', async () => {
    const rows = list([row()]);
    const global = model('rive', {audioLevel: field('number', 0), fontRows: {type: 'list', accessor: rows}});
    const x = setupViewModels(model('Main', {}), {rive: global});
    x.api.widgetState.riveReady = false;
    await x.api.onSingularValue({riveaudioLevel: 12.5, rivefontRows: {family: [{score: '12.5', title: 'updated'}]}});
    assert.equal(x.api.widgetState.pendingInitialValues.riveaudioLevel, 12.5);
    assert.ok(x.api.widgetState.pendingInitialValues.rivefontRows);
    assert.equal(x.api.widgetState.audioAssetUrls.riveaudioLevel, undefined);
    assert.equal(x.api.widgetState.metricFontData.rivefontRows, undefined);
    x.api.widgetState.riveReady = true;
    await x.api.onSingularValue({...x.api.widgetState.pendingInitialValues});
    assert.equal(global.number('audioLevel').value, 12.5);
    assert.equal(rows.instanceAt(0).number('score').value, 12.5);
    assert.equal(rows.instanceAt(0).string('title').value, 'updated');
  });

  test('prefixed global values survive startup before their property metadata is available', async () => {
    const rows = list([row()]);
    const global = model('rive', {audioLevel: field('number', 0), fontRows: {type: 'list', accessor: rows}});
    const x = setupViewModels(model('Main', {}), {rive: global});
    x.api.widgetState.riveReady = false;
    x.api.widgetState.riveProps = {};
    await x.api.onSingularValue({riveaudioLevel: 12.5, rivefontRows: {family: [{score: '12.5'}]}});
    assert.equal(x.api.widgetState.pendingInitialValues.riveaudioLevel, 12.5);
    assert.ok(x.api.widgetState.pendingInitialValues.rivefontRows);
    assert.equal(x.api.widgetState.metricFontData.rivefontRows, undefined);
    x.api.widgetState.riveProps = x.api.getAllViewModelProperties(x.runtime).props;
    x.api.widgetState.riveReady = true;
    await x.api.onSingularValue({...x.api.widgetState.pendingInitialValues});
    assert.equal(global.number('audioLevel').value, 12.5);
    assert.equal(rows.instanceAt(0).number('score').value, 12.5);
  });

  test('bound fonts and audio controls route by metadata; legacy font assets are ignored', async () => {
    const main = model('Main', {titleFont: field('font', null)});
    const x = setupViewModels(main, {}, {referencedAudioAssets: {Music: {fieldId: 'Music', asset: {}}}});
    let decoded = 0, released = 0;
    x.fontRuntime.decodeFont = async () => ({id: ++decoded, unref() {released++;}});
    x.api.fontBytesCache.set('Test Font|400|normal|auto', Promise.resolve(new Uint8Array([1])));
    await x.api.onSingularValue({
      Inter: {fontData: {family: 'Test Font'}}, titleFont: {fontData: {family: 'Test Font'}},
      Music: {url: 'https://example.com/music.mp3'},
    });
    assert.ok(main.font('titleFont').value);
    assert.equal(decoded, 1); assert.equal(released, 1);
    assert.equal(x.api.widgetState.metricFontData.Inter, undefined);
    assert.ok(x.api.widgetState.pendingInitialValues.Inter);
    assert.equal(x.api.widgetState.audioAssetUrls.Music, 'https://example.com/music.mp3');
    assert.equal(x.api.widgetState.pendingInitialValues.titleFont, undefined);
    assert.equal(x.api.widgetState.pendingInitialValues.Music, undefined);
  });

  test('font and audio startup data remain pending until binding and asset discovery', async () => {
    const main = model('Main', {Inter: field('font', null)}), x = setupViewModels(main);
    x.api.widgetState.riveReady = false;
    x.api.widgetState.dataBoundFontProperties = {};
    await x.api.onSingularValue({Inter: {fontData: {family: 'Test Font'}}, Music: 'https://example.com/music.mp3'});
    assert.equal(x.api.widgetState.metricFontData.Inter, undefined);
    assert.equal(x.api.widgetState.audioAssetUrls.Music, undefined);
    assert.ok(x.api.widgetState.pendingInitialValues.Inter); assert.ok(x.api.widgetState.pendingInitialValues.Music);
    x.api.getAllViewModelProperties(x.runtime);
    x.api.widgetState.referencedAudioAssets.Music = {asset: {}};
    x.api.widgetState.riveReady = true;
    x.fontRuntime.decodeFont = async () => ({unref() {}});
    x.api.fontBytesCache.set('Test Font|400|normal|auto', Promise.resolve(Uint8Array.of(1)));
    await x.api.onSingularValue({...x.api.widgetState.pendingInitialValues});
    assert.equal(x.api.widgetState.metricFontData.Inter.family, 'Test Font');
    assert.equal(x.api.widgetState.audioAssetUrls.Music, 'https://example.com/music.mp3');
    assert.equal(x.api.widgetState.pendingInitialValues.Inter, undefined);
    assert.equal(x.api.widgetState.pendingInitialValues.Music, undefined);
  });

  test('a global ID collision preserves Main and numbers the global control independently', () => {
    const main = model('Main', {Globalcolor1: field('number', 1)});
    const global = model('Global', {color1: field('number', 2)});
    const x = setupViewModels(main, {Global: global});
    assert.equal(x.discovered.props.Globalcolor1.fieldId, 'Globalcolor1');
    assert.equal(x.discovered.props['global:Global:color1'].fieldId, 'Globalcolor12');
    assert.equal(x.errors.length, 0);
    x.api.updateDynamicProperties({Globalcolor1: 10, Globalcolor12: 20});
    assert.equal(main.number('Globalcolor1').value, 10);
    assert.equal(global.number('color1').value, 20);
  });

  test('ambiguous global Model/property paths are all exposed with numeric suffixes', () => {
    const globals = {
      AB: model('AB', {c: field('number', 0)}), A: model('A', {Bc: field('number', 0)}),
      Global: model('Global', {'score value': field('number', 0), 'score-value': field('number', 0), count: field('number', 0)}),
    };
    const x = setupViewModels(model('Main', {}), globals);
    assert.deepEqual(Object.values(x.discovered.props).map(prop => prop.fieldId),
      ['ABc2', 'ABc', 'Globalscorevalue', 'Globalscorevalue2', 'Globalcount']);
    assert.equal(x.errors.length, 0);
  });

  test('global IDs cannot replace configuration or audio asset controls', () => {
    const globals = {rive: model('rive', {artboard: field('number', 0)}),
      I: model('I', {nter: field('number', 0)}), M: model('M', {usic: field('number', 0)})};
    const x = setupViewModels(model('Main', {}), globals, {
      referencedAudioAssets: {audio: {fieldId: 'Music'}},
    });
    assert.deepEqual(Object.values(x.discovered.props).map(prop => prop.fieldId), ['riveartboard2', 'Inter', 'Music2']);
    assert.equal(x.errors.length, 0);
  });

  test('adding globals does not rename existing disambiguated Main IDs', () => {
    const main = model('Main', {'score value': field('number', 0), 'score-value': field('number', 0)});
    const before = setupViewModels(main, {}).discovered.props;
    const x = setupViewModels(main, {Global: model('Global', {color1: field('number', 0)})});
    assert.equal(x.discovered.props['score value'].fieldId, before['score value'].fieldId);
    assert.equal(x.discovered.props['score-value'].fieldId, before['score-value'].fieldId);
  });

  test('first JSON update retains authored row identity and internal styling', () => {
    const original = row(); const x = setup([original]);
    x.apply([{title: 'TestTest', subtitle: 'tetetet', visible: true}]);
    assert.equal(x.rows.instanceAt(0), original);
    assert.equal(original.string('title').value, 'TestTest');
    assert.equal(original.number('size__').value, 24);
    assert.equal(x.rows.removed, 0);
    assert.deepEqual(x.plays, ['Machine']);
  });

  test('growing a list creates independent authored default instances', () => {
    const x = setup(); x.apply([{title: 'first'}, {title: 'second'}]);
    assert.equal(x.rows.length, 2);
    assert.equal(x.rows.instanceAt(1).number('size__').value, 24);
    assert.notEqual(x.rows.instanceAt(0), x.rows.instanceAt(1));
    assert.equal(x.rows.instanceAt(0).string('title').value, 'first');
  });

  test('clearing and repopulating retains the inferred model and authored defaults', () => {
    const x = setup(); x.apply([]); assert.equal(x.rows.length, 0);
    x.apply([{title: 'repopulated'}]);
    assert.equal(x.rows.instanceAt(0).string('title').value, 'repopulated');
    assert.equal(x.rows.instanceAt(0).number('size__').value, 24);
  });

  for (const key of ['table', 'customControlNodeId']) {
    test(`table wrapper ${key} accepts rows without a hardcoded node name`, () => {
      const x = setup(); x.apply({[key]: [{title: 'wrapped'}]});
      assert.equal(x.rows.length, 1);
      assert.equal(x.rows.instanceAt(0).string('title').value, 'wrapped');
    });
  }

  test('JSON strings, array objects, and single rows use the same list path', () => {
    const x = setup();
    x.apply(JSON.stringify({table: [{title: 'string wrapper'}]}));
    assert.equal(x.rows.instanceAt(0).string('title').value, 'string wrapper');
    x.apply({title: 'single row'});
    assert.equal(x.rows.instanceAt(0).string('title').value, 'single row');
  });

  test('invalid list structure cannot delete or replace live rows', () => {
    const original = row(); const x = setup([original]);
    for (const invalid of [null, 'broken JSON', 2, [null], [{title: 'partial'}, 'bad'], {groups: [], fields: {}}]) x.apply(invalid);
    assert.equal(x.rows.length, 1);
    assert.equal(x.rows.instanceAt(0), original);
    assert.equal(original.string('title').value, 'authored');
    assert.equal(x.rows.removed, 0);
    assert.equal(x.warnings.length, 6);
  });

  test('numeric strings are converted according to the row schema', () => {
    const x = setup(); x.apply([{score: '12.5', title: '0012'}]);
    assert.equal(x.rows.instanceAt(0).number('score').value, 12.5);
    assert.equal(x.rows.instanceAt(0).string('title').value, '0012');
  });

  test('editing decimals updates Rive without republishing or rewriting the Singular UI', async () => {
    const x = setup();
    x.api.widgetState.riveReady = true;
    x.api.widgetState.defaultVMName = 'Root';
    const score = field('number', 5);
    x.api.widgetState.riveProps = {score: {type: 'number', accessor: score.accessor, propertyName: 'score', parentPath: '', vmName: 'Root'}};
    let uiPublications = 0;
    x.sdk.setCustomWidgetUI = () => {uiPublications++; return {success: true};};
    x.api.generateUIModel();
    assert.equal(uiPublications, 1);
    for (const value of ['12', '12.', '12.5', 12.5, '-0.125']) await x.api.onSingularValue({score: value});
    assert.equal(score.accessor.value, -0.125);
    assert.equal(uiPublications, 1);
  });

  test('small decimals arriving in JavaScript exponential notation remain numbers', () => {
    const x = setup();
    for (const value of [0.0000001, '0.0000001', String(0.0000001), '-1.25e-7', '1.25E+3']) {
      const normalized = x.apply([{score: value}]);
      assert.equal(normalized[0].score, Number(value));
      assert.equal(x.rows.instanceAt(0).number('score').value, Number(value));
    }
  });

  test('normalized list JSON contains numbers and preserves numeric text and the caller payload', () => {
    const x = setup();
    const incoming = [{score: '25', title: '0012', size__: '10', unknown: '25'}];
    const normalized = x.apply(incoming);
    assert.equal(normalized[0].score, 25);
    assert.equal(normalized[0].title, '0012');
    assert.equal(normalized[0].size__, 10);
    assert.equal(normalized[0].unknown, '25');
    assert.equal(incoming[0].score, '25');
    assert.equal(incoming[0].size__, '10');
    assert.equal(x.rows.instanceAt(0).number('size__').value, 24);
    assert.equal(JSON.parse(x.prop._lastListData)[0].score, 25);
    x.apply(normalized);
    x.apply(incoming);
    assert.equal(x.plays.length, 1);
  });

  test('numeric JSON normalization preserves arrays, table wrappers, and single-row shapes', () => {
    for (const input of [[{score: '25'}], {table: [{score: '25'}]}, {score: '25'}]) {
      for (const encoded of [false, true]) {
        const x = setup();
        const normalized = x.apply(encoded ? JSON.stringify(input) : input);
        const value = encoded ? JSON.parse(normalized) : normalized;
        if (Array.isArray(input)) assert.equal(value[0].score, 25);
        else if (input.table) assert.equal(value.table[0].score, 25);
        else assert.equal(value.score, 25);
      }
    }
    const x = setup();
    const alreadyNumeric = '[ { "score": 25 } ]';
    assert.equal(x.apply(alreadyNumeric), alreadyNumeric);
  });

  test('new and replacement rows normalize using their declared model and release schema templates', () => {
    const x = setup([]);
    const profile = () => model('Profile', {size: field('number', 12), label: field('string', '')});
    let released = 0;
    x.definitions.set('NumericRow', {properties: [{name: 'profile', type: 'viewModel'}], defaultInstance() {
      const result = model('NumericRow', {profile: {type: 'viewModel', instance: profile()}});
      result.cleanup = () => released++;
      return result;
    }});
    const payload = [{_vm: 'NumericRow', profile: {size: '25', label: '025'}}];
    const normalized = x.apply(payload);
    assert.equal(normalized[0].profile.size, 25);
    assert.equal(normalized[0].profile.label, '025');
    assert.equal(payload[0].profile.size, '25');
    assert.equal(x.rows.instanceAt(0).viewModel('profile').number('size').value, 25);
    assert.equal(released, 1);
    x.apply([{_vm: 'Row', score: '2a91'}]);
    assert.equal(JSON.parse(x.prop._lastListData)[0].score, 0);
  });

  test('keyed reordering uses the correct numeric schema for heterogeneous rows', () => {
    const numeric = model('NumericRow', {id: field('string', 'number'), value: field('number', 1)});
    const text = model('TextRow', {id: field('string', 'text'), value: field('string', '0012')});
    const x = setup([numeric, text]);
    x.apply([{id: 'number', value: '25'}, {id: 'text', value: '0012'}]);
    const normalized = x.apply([{id: 'text', value: '0025'}, {id: 'number', value: '26'}]);
    assert.equal(normalized[0].value, '0025');
    assert.equal(normalized[1].value, 26);
    assert.equal(x.rows.instanceAt(0), text);
    assert.equal(text.string('value').value, '0025');
    assert.equal(numeric.number('value').value, 26);
  });

  test('the widget keeps numeric JSON internally without writing back to Singular or changing the input', async () => {
    const x = setup();
    x.api.widgetState.riveReady = true;
    const score = field('number', 5);
    x.api.widgetState.riveProps = {rows: x.prop, score: {type: 'number', accessor: score.accessor}};
    x.sdk.setCustomWidgetUI = () => assert.fail('Value updates must not republish the UI');
    const original = {rows: '[{"score":"12.375","title":"0012"}]', score: '3.0', other: '25'};
    await x.api.onSingularValue(original);
    assert.equal(x.api.widgetState.pendingInitialValues.score, 3);
    const savedRows = JSON.parse(x.api.widgetState.pendingInitialValues.rows);
    assert.equal(savedRows[0].score, 12.375);
    assert.equal(savedRows[0].title, '0012');
    assert.equal(x.api.widgetState.pendingInitialValues.other, '25');
    assert.equal(score.accessor.value, 3);
    assert.equal(x.rows.instanceAt(0).number('score').value, 12.375);
    assert.equal(original.score, '3.0');
    assert.equal(JSON.parse(original.rows)[0].score, '12.375');
    await x.api.onSingularValue(original);
    assert.equal(x.plays.length, 1);
  });

  test('numeric normalization does not restore consumed font keys to pending initial values', async () => {
    const x = setup();
    x.api.widgetState.riveReady = true;
    const score = field('number', 5);
    x.api.widgetState.riveProps = {score: {type: 'number', accessor: score.accessor}};
    x.api.widgetState.dataBoundFontProperties.ExampleRegular = {accessor: {}};
    await x.api.onSingularValue({score: '25', ExampleRegular: {fontData: {family: 'Inter', weight: '400'}}});
    assert.equal(x.api.widgetState.pendingInitialValues.score, 25);
    assert.equal(x.api.widgetState.pendingInitialValues.ExampleRegular, undefined);
  });

  test('all three numeric transport variants preserve values without rescaling', () => {
    const x = setup();
    x.apply([{ordinaryNumber: '12.5', normalizedNumber: 50, counter: 3}]);
    const first = x.rows.instanceAt(0);
    assert.equal(first.number('ordinaryNumber').value, 12.5);
    assert.equal(first.number('normalizedNumber').value, 50);
    assert.equal(first.number('counter').value, 3);
    x.apply([{ordinaryNumber: 12.5, normalizedNumber: '0.5', counter: '4'}]);
    assert.equal(first.number('ordinaryNumber').value, 12.5);
    assert.equal(first.number('normalizedNumber').value, 0.5);
    assert.equal(first.number('counter').value, 4);
  });

  test('invalid numeric values reset the number to zero without partial parsing', () => {
    const x = setup();
    for (const value of ['', '   ', null, false, true, 'aaaa', '2a91', '12px', '12,5', '0x19', '1e', '1e+', '1e2x', '1..2', Infinity, -Infinity, NaN, 'Infinity', [], {}]) {
      x.apply([{score: 19}]);
      x.apply([{score: value}]);
      assert.equal(x.rows.instanceAt(0).number('score').value, 0);
    }
    assert.equal(x.warnings.length, 0);
  });

  test('decimal strings retain signs, fractions, whitespace, and leading zeros', () => {
    const x = setup();
    for (const [value, expected] of [['25', 25], ['3.0', 3], [3.125, 3.125], ['  -12.5  ', -12.5], ['+25', 25], ['.5', 0.5], ['1.', 1], ['0012', 12], [0.25, 0.25], ['2e3', 2000]]) {
      x.apply([{score: value}]);
      assert.equal(x.rows.instanceAt(0).number('score').value, expected);
    }
  });

  test('boolean strings do not turn false into true', () => {
    const x = setup(); x.apply([{visible: 'false'}]);
    assert.equal(x.rows.instanceAt(0).boolean('visible').value, false);
    x.apply([{visible: '1'}]); assert.equal(x.rows.instanceAt(0).boolean('visible').value, true);
    x.apply([{visible: 'maybe'}]); assert.equal(x.rows.instanceAt(0).boolean('visible').value, true);
    assert.equal(x.warnings.length, 1);
  });

  test('ordinary dynamic numeric and boolean controls use the same normalization', () => {
    const x = setup(); const number = field('number', 5), boolean = field('boolean', true);
    x.api.widgetState.riveProps = {
      score: {type: 'number', accessor: number.accessor, path: 'score'},
      visible: {type: 'boolean', accessor: boolean.accessor, path: 'visible'},
    };
    x.api.updateDynamicProperties({score: '2.25', visible: 'false'});
    assert.equal(number.accessor.value, 2.25); assert.equal(boolean.accessor.value, false);
    x.api.updateDynamicProperties({score: ''}); assert.equal(number.accessor.value, 0);
    x.api.updateDynamicProperties({score: '25'}); assert.equal(number.accessor.value, 25);
    x.api.updateDynamicProperties({score: '2a91'}); assert.equal(number.accessor.value, 0);
    x.api.updateDynamicProperties({score: '25'});
    x.api.updateDynamicProperties({visible: true}); assert.equal(number.accessor.value, 25);
  });

  test('internal animation values cannot be overwritten through row JSON', () => {
    const x = setup(); x.apply([{title: 'safe', size__: 0, _private: 'ignored'}]);
    assert.equal(x.rows.instanceAt(0).number('size__').value, 24);
  });

  test('nested row models and enum values round-trip through JSON', () => {
    const nested = model('Profile', {score: field('number', 1), enabled: field('boolean', true)});
    const entry = model('Row', {profile: {type: 'viewModel', instance: nested},
      mode: {type: 'enumType', accessor: {value: 'Clock', values: ['Clock', 'Timer']}}});
    const x = setup([entry]);
    x.apply([{profile: {score: '3.5', enabled: 'false'}, mode: 'Timer'}]);
    const saved = x.api.readInstanceProperties(entry);
    assert.equal(saved.profile.score, 3.5); assert.equal(saved.profile.enabled, false); assert.equal(saved.mode, 'Timer');
    x.apply([{mode: '0'}]); assert.equal(entry.enum('mode').value, 'Clock');
    x.apply([{mode: 'Timer', profile: {score: '2a91'}}]);
    assert.equal(nested.number('score').value, 0);
    x.apply([{mode: 'unknown option'}]); assert.equal(entry.enum('mode').value, 'Timer');
    assert.equal(x.warnings.length, 1);
  });

  test('stable IDs preserve rows when deleting and reordering', () => {
    const a = row({id: 'a', title: 'A'}), b = row({id: 'b', title: 'B'}), c = row({id: 'c', title: 'C'});
    const x = setup([a, b, c]);
    x.apply([{id: 'a', title: 'A'}, {id: 'b', title: 'B'}, {id: 'c', title: 'C'}]);
    x.apply([{id: 'c', title: 'C'}, {id: 'a', title: 'A'}]);
    assert.equal(x.rows.length, 2); assert.equal(x.rows.instanceAt(0), c); assert.equal(x.rows.instanceAt(1), a);
  });

  test('an unchanged payload restores keyed order after a runtime sort', () => {
    const a = row({id: 'a'}), b = row({id: 'b'}); const x = setup([a, b]);
    const data = [{id: 'a'}, {id: 'b'}]; x.apply(data); x.rows.rows.reverse(); x.apply(data);
    assert.equal(x.rows.instanceAt(0), a); assert.equal(x.rows.instanceAt(1), b);
    assert.equal(x.plays.length, 2);
    x.apply(data); assert.equal(x.plays.length, 2);
  });

  test('failed row creation remains retryable with identical JSON', () => {
    const x = setup([], null); const data = [{_vm: 'Late', title: 'retry'}]; x.apply(data);
    assert.equal(x.rows.length, 0); assert.equal(x.prop._lastListData, undefined);
    x.definitions.set('Late', {defaultInstance: () => row({}, 'Late'), properties: row().properties});
    x.apply(data); assert.equal(x.rows.length, 1); assert.equal(x.rows.instanceAt(0).string('title').value, 'retry');
  });

  test('failed insertion is detected and can be retried', () => {
    const x = setup([]); x.rows.failAdd = true; const data = [{title: 'retry'}]; x.apply(data);
    assert.equal(x.prop._lastListData, undefined); x.rows.failAdd = false; x.apply(data);
    assert.equal(x.rows.length, 1);
  });

  test('a missing row model cannot shift later rows into the failed row position', () => {
    const x = setup([]);
    const data = [{_vm: 'Late', title: 'first'}, {_vm: 'Row', title: 'second'}];
    x.apply(data); assert.equal(x.rows.length, 0);
    x.definitions.set('Late', {properties: row().properties, defaultInstance: () => row({}, 'Late')});
    x.apply(data);
    assert.equal(x.rows.length, 2);
    assert.equal(x.rows.instanceAt(0).string('title').value, 'first');
    assert.equal(x.rows.instanceAt(1).string('title').value, 'second');
  });

  test('numeric row IDs, including zero, preserve identity during reordering', () => {
    const a = model('Row', {id: field('number', 0), title: field('string', 'A')});
    const b = model('Row', {id: field('number', 1), title: field('string', 'B')});
    const x = setup([a, b]);
    x.apply([{id: 0, title: 'A'}, {id: 1, title: 'B'}]);
    x.apply([{id: '1', title: 'B'}, {id: '0', title: 'A'}]);
    assert.equal(x.rows.instanceAt(0), b); assert.equal(x.rows.instanceAt(1), a);
  });

  test('explicit row model changes replace the row with that model default', () => {
    const original = row(); const x = setup([original]);
    x.definitions.set('Other', {properties: row().properties, defaultInstance: () => row({}, 'Other')});
    x.apply([{_vm: 'Other', title: 'other'}]);
    assert.equal(x.rows.instanceAt(0).viewModelName, 'Other');
    assert.equal(x.rows.instanceAt(0).string('title').value, 'other');
    assert.equal(x.rows.instanceAt(0).number('size__').value, 24);
  });

  test('removed created rows are not retained in the widget list bookkeeping', () => {
    const x = setup([]); x.apply([{title: 'one'}, {title: 'two'}]);
    assert.equal(x.prop.addedInstances.length, 2); x.apply([]); assert.equal(x.prop.addedInstances.length, 0);
  });
});

describe('Startup and lifecycle', () => {
  const fileUrl = 'https://files.test/example.riv';
  function start(options) {
    const x = createHarness(), runtime = installLifecycleRuntime(x, options);
    x.api.widgetState.fileUrl = fileUrl;
    x.api.initializeRive(fileUrl);
    return Object.assign(x, runtime);
  }

  test('lifecycle: initialization keeps auto-binding and selected artboard/state machine configuration', () => {
    const x = createHarness(), {instances} = installLifecycleRuntime(x);
    Object.assign(x.api.widgetState, {artboardName: 'Second', stateMachineName: 'Animate'});
    x.api.initializeRive(fileUrl);
    const config = instances[0].config;
    assert.equal(config.src, fileUrl); assert.equal(config.canvas, x.elements.get('canvas'));
    assert.equal(config.autoBind, true); assert.equal(config.autoplay, true); assert.equal(config.useOffscreenRenderer, true);
    assert.equal(config.artboard, 'Second'); assert.equal(config.stateMachine, 'Animate');
    assert.equal(Object.hasOwn(config, 'stateMachines'), false);
    assert.equal(config.layout.fit, 'Contain'); assert.equal(x.api.widgetState.riveReady, false);
  });

  test('lifecycle: Canvas configuration omits the WebGL offscreen option', () => {
    const x = createHarness(), {instances} = installLifecycleRuntime(x);
    x.api.widgetState.runtime = 'canvas'; x.api.initializeRive(fileUrl);
    assert.equal(Object.hasOwn(instances[0].config, 'useOffscreenRenderer'), false);
  });

  test('startup: Singular values arriving before load are merged and replayed against bound accessors', async () => {
    const root = model('Main', {score: field('number', 1), title: field('string', 'authored')}), x = createHarness();
    const {instances} = installLifecycleRuntime(x, {root});
    const initial = {rive_file_url: fileUrl, rive_layout: '0', score: '3.0', title: 'initial'};
    await x.callbacks.onInit(initial);
    await x.callbacks.onValue({score: '12.5'});
    assert.equal(root.number('score').value, 1);
    instances[0].config.onLoad();
    assert.equal(x.publications.length, 1);
    x.runTimers(0); await flushAsync();
    assert.equal(root.number('score').value, 12.5); assert.equal(root.string('title').value, 'initial');
    assert.equal(initial.score, '3.0'); assert.equal(x.publications.length, 1);
    assert.equal(instances.length, 1); assert.equal(x.api.widgetState.pendingInitialValues.score, 12.5);
  });

  test('startup: persisted artboard selection is resolved before publishing controls', async () => {
    const x = start({artboards: ['Main', 'Second']});
    x.api.widgetState.pendingInitialValues = {riveartboard: '1'};
    x.instances[0].config.onLoad();
    assert.equal(x.publications.length, 0); assert.equal(x.instances[0].cleanups, 0);
    assert.equal(x.api.widgetState.artboardName, 'Second');
    x.runTimers(0); await flushAsync();
    assert.equal(x.instances[0].cleanups, 1); assert.equal(x.instances.length, 2);
    assert.equal(x.instances[1].config.artboard, 'Second');
    x.instances[1].config.onLoad(); x.runTimers(0); await flushAsync();
    assert.equal(x.publications.length, 1); assert.equal(x.instances.length, 2);
  });

  test('startup: persisted state machine selection reloads outside onLoad and then settles', async () => {
    const x = start({machines: ['Machine', 'Alternate']});
    x.api.widgetState.pendingInitialValues = {rivestatemachineselect: '1'};
    x.instances[0].config.onLoad();
    assert.equal(x.publications.length, 0); assert.equal(x.instances[0].cleanups, 0);
    x.runTimers(0); await flushAsync();
    assert.equal(x.instances[1].config.stateMachine, 'Alternate');
    x.instances[1].config.onLoad(); x.runTimers(0); await flushAsync();
    assert.equal(x.api.widgetState.stateMachineIndex, 1); assert.equal(x.instances.length, 2);
    assert.equal(x.publications.length, 1);
  });

  test('lifecycle: callbacks and reveal timers from an old load cannot affect a newer instance', () => {
    const x = start();
    x.instances[0].config.onLoad();
    assert.equal(x.api.widgetState.riveReady, true);
    x.api.initializeRive('https://files.test/new.riv');
    const current = x.instances[1];
    x.instances[0].config.onLoad(); x.runTimers(400);
    assert.equal(x.api.widgetState.r, current); assert.equal(x.api.widgetState.riveReady, false);
    assert.equal(x.publications.length, 1); assert.equal(x.elements.get('canvas').classList.contains('ready'), false);
    current.config.onLoad(); x.runTimers(400);
    assert.equal(x.elements.get('canvas').classList.contains('ready'), true);
  });

  test('lifecycle: stale asset-loader callbacks cannot register assets after a newer load', () => {
    const x = start(), stale = x.instances[0].config.assetLoader;
    x.api.initializeRive('https://files.test/new.riv');
    assert.equal(stale({isAudio: true, name: 'Old.wav'}, []), false);
    assert.deepEqual(Object.keys(x.api.widgetState.dataBoundFontProperties), []);
  });

  test('asset loader: embedded and CDN assets remain owned by Rive, and unknown assets are not intercepted', () => {
    const x = start(), loader = x.instances[0].config.assetLoader;
    for (const [asset, bytes] of [
      [{isFont: true, name: 'Embedded.ttf'}, Uint8Array.of(1)],
      [{isFont: true, name: 'Hosted.ttf', cdnUuid: 'some-cdn-id'}, []],
      [{isAudio: true, name: 'Hosted.wav', cdnUuid: 'some-cdn-id'}, []],
      [{isImage: true, name: 'picture.png'}, []],
    ]) assert.equal(loader(asset, bytes), false);
    assert.equal(Object.keys(x.api.widgetState.dataBoundFontProperties).length, 0);
    assert.equal(Object.keys(x.api.widgetState.referencedAudioAssets).length, 0);
  });

  test('asset loader: referenced fonts are not intercepted or exposed as legacy controls', () => {
    const x = start();
    x.fontRuntime.decodeFont = () => assert.fail('Font assets are owned by Rive');
    const asset = {isFont: true, name: 'Example-Regular.ttf', setFont() {assert.fail('No asset overrides');}};
    assert.equal(x.instances[0].config.assetLoader(asset, []), false);
    x.instances[0].config.onLoad();
    assert.ok(!x.publications[0].fields.some(field => field.id === 'ExampleRegular'));
    assert.ok(!x.publications[0].groups.some(group => group.title === 'Fonts'));
    assert.equal('referencedFontAssets' in x.api.widgetState, false);
  });

  test('startup: bound font and audio values received before discovery replay and settle after loading', async () => {
    const root = model('Main', {titleFont: field('font', null)}), x = start({root});
    const audio = [], decodedFont = {unref() {}}, decodedAudio = {unref() {}};
    x.fontRuntime.decodeFont = async () => decodedFont;
    x.fontRuntime.decodeAudio = async () => decodedAudio;
    x.api.fontBytesCache.set('Example|400|italic|auto', Promise.resolve(Uint8Array.of(1)));
    x.context.fetch = async () => bytesResponse();
    const values = {titleFont: {fontData: {family: 'Example', style: 'italic'}}, Music: 'https://media.test/a.wav'};
    await x.callbacks.onValue(values);
    const register = instance => instance.config.assetLoader({isAudio: true, name: 'Music.wav', setAudioSource(value) {audio.push(value);}}, []);
    register(x.instances[0]); x.instances[0].config.onLoad();
    x.runTimers(0); await flushAsync();
    assert.equal(x.instances.length, 2);
    register(x.instances[1]); assert.deepEqual(audio, [decodedAudio]);
    x.instances[1].config.onLoad(); x.runTimers(0); await flushAsync();
    assert.equal(root.font('titleFont').value, decodedFont);
    assert.equal(x.api.widgetState.metricFontData.titleFont.style, 'italic');
    await x.callbacks.onValue(values); assert.equal(x.instances.length, 2);
  });

  test('late assets: pending audio values replay outside assetLoader', async () => {
    const x = start(); x.instances[0].config.onLoad();
    x.fontRuntime.decodeAudio = async () => ({unref() {}});
    x.context.fetch = async () => bytesResponse();
    await x.callbacks.onValue({Music: 'https://media.test/a.wav'});
    x.instances[0].config.assetLoader({isAudio: true, name: 'Music.wav', setAudioSource() {}}, []);
    assert.equal(x.instances[0].cleanups, 0);
    x.runTimers(0); await flushAsync();
    assert.equal(x.instances[0].cleanups, 1); assert.equal(x.instances.length, 2);
  });

  test('audio asset collisions are reported without replacing another asset or published property', () => {
    const root = model('Main', {Published: field('string', 'authored')}), x = start({root});
    const loader = x.instances[0].config.assetLoader;
    assert.equal(loader({isAudio: true, name: 'Shared.wav'}, []), true);
    for (const name of ['S-hared.wav', 'riveartboard.wav', '!!!.wav']) assert.equal(loader({isAudio: true, name}, []), false);
    x.instances[0].config.onLoad();
    assert.equal(loader({isAudio: true, name: 'Published.wav'}, []), false);
    assert.equal(x.api.widgetState.referencedAudioAssets.Shared.assetName, 'Shared.wav');
    assert.equal(x.errors.length, 4);
    const ids = x.publications[0].fields.map(field => field.id);
    assert.equal(new Set(ids).size, ids.length);
  });

  test('font properties and audio names matching Object properties are routed normally', async () => {
    const root = model('Main', {constructor: field('font', null)}), x = start({root});
    const decoded = {unref() {}};
    x.instances[0].config.assetLoader({isAudio: true, name: 'toString.wav', setAudioSource() {}}, []);
    x.instances[0].config.onLoad();
    x.api.fontBytesCache.set('Example|400|normal|auto', Promise.resolve(Uint8Array.of(1)));
    x.fontRuntime.decodeFont = async () => decoded;
    await x.callbacks.onValue({constructor: {family: 'Example'}});
    assert.equal(root.font('constructor').value, decoded);
    const fields = x.publications[0].fields;
    assert.equal(fields.find(field => field.id === 'constructor').defaultValue.fontData.family, 'Inter');
    assert.equal(fields.find(field => field.id === 'toString').defaultValue, '');
    assert.equal(x.errors.length, 0);
  });

  test('asset loader: cached audio is set synchronously before artboard initialization', () => {
    const x = start(), applied = [], decoded = {unref() {assert.fail('cache must retain the wrapper');}};
    x.api.widgetState.audioAssetUrls.IntroSound = '//media.test/a.wav';
    x.api.audioDecodedCache['https://media.test/a.wav'] = decoded;
    assert.equal(x.instances[0].config.assetLoader({isAudio: true, name: 'Intro Sound.wav', setAudioSource(value) {applied.push(value);}}, []), true);
    assert.deepEqual(applied, [decoded]);
    assert.equal(x.api.widgetState.referencedAudioAssets.IntroSound.fieldId, 'IntroSound');
  });

  test('audio startup: a URL change decodes before reloading, then repeated values do not reload again', async () => {
    const x = start(), gate = deferred(), decoded = {unref() {}};
    x.instances[0].config.onLoad();
    x.instances[0].config.assetLoader({isAudio: true, name: 'Music.wav', setAudioSource() {}}, []);
    x.context.fetch = () => gate.promise;
    let decodes = 0;
    x.fontRuntime.decodeAudio = async () => {decodes++; return decoded;};
    await x.callbacks.onValue({Music: 'https://media.test/music.wav'});
    assert.equal(x.instances.length, 1); assert.equal(x.instances[0].cleanups, 1);
    gate.resolve(bytesResponse()); await flushAsync();
    assert.equal(x.instances.length, 2); assert.equal(decodes, 1);
    const applied = [];
    x.instances[1].config.assetLoader({isAudio: true, name: 'Music.wav', setAudioSource(value) {applied.push(value);}}, []);
    assert.deepEqual(applied, [decoded]);
    x.instances[1].config.onLoad(); x.runTimers(0); await flushAsync();
    await x.callbacks.onValue({Music: 'https://media.test/music.wav'});
    assert.equal(x.instances.length, 2); assert.equal(decodes, 1);
  });

  test('late assets: repeated audio registration coalesces UI refreshes and preserves current values', () => {
    const x = start(); x.instances[0].config.onLoad();
    const loader = x.instances[0].config.assetLoader;
    x.api.widgetState.audioAssetUrls.A = 'https://media.test/a.wav';
    // A cached source keeps this test entirely synchronous.
    x.api.audioDecodedCache['https://media.test/a.wav'] = {};
    loader({isAudio: true, name: 'A.wav', setAudioSource() {}}, []);
    loader({isAudio: true, name: 'B.wav'}, []);
    assert.equal(x.publications.length, 1);
    x.runTimers(100);
    assert.equal(x.publications.length, 2);
    const fields = x.publications[1].fields;
    assert.equal(fields.find(field => field.id === 'A').defaultValue, 'https://media.test/a.wav');
    assert.equal(fields.find(field => field.id === 'B').defaultValue, '');
  });

  test('reload races: only the newest file is initialized when old audio prefetch finishes late', async () => {
    const x = start(), first = deferred(), second = deferred(); let requests = 0;
    x.api.widgetState.audioAssetUrls.Music = 'https://media.test/music.wav';
    x.context.fetch = () => ++requests === 1 ? first.promise : second.promise;
    x.fontRuntime.decodeAudio = async () => ({unref() {}});
    x.api.reloadRive('https://files.test/old.riv');
    x.api.reloadRive('https://files.test/new.riv');
    second.resolve(bytesResponse([2])); await flushAsync();
    assert.equal(x.instances.length, 2); assert.equal(x.instances[1].config.src, 'https://files.test/new.riv');
    first.resolve(bytesResponse([1])); await flushAsync();
    assert.equal(x.instances.length, 2);
  });

  test('artboard updates: a selection change clears the old machine and repeating it does not reload', async () => {
    const x = start({artboards: ['Main', 'Second']}); x.instances[0].config.onLoad();
    await x.callbacks.onValue({riveartboard: '1'}); await flushAsync();
    assert.equal(x.instances.length, 2); assert.equal(x.instances[1].config.artboard, 'Second');
    assert.equal(x.instances[1].config.stateMachine, undefined);
    x.instances[1].config.onLoad(); x.runTimers(0); await flushAsync();
    await x.callbacks.onValue({riveartboard: '1'});
    assert.equal(x.instances.length, 2);
    assert.ok(x.releasedArtboards.includes(1));
  });

  test('configuration: changing layout reloads once; malformed artboard and machine indices do nothing', async () => {
    const x = start(); x.instances[0].config.onLoad();
    await x.callbacks.onValue({rive_layout: '1'}); await flushAsync();
    assert.equal(x.instances.length, 2); assert.equal(x.instances[1].config.layout.fit, 'Cover');
    x.instances[1].config.onLoad();
    await x.callbacks.onValue({rive_layout: '1', riveartboard: '999', rivestatemachineselect: '-1'});
    assert.equal(x.instances.length, 2);
  });

  test('configuration: changing files clears previous artboard and machine choices but retains pending data', async () => {
    const x = start(); x.instances[0].config.onLoad();
    await x.callbacks.onValue({rive_file_url: 'https://files.test/new.riv', score: '12.5'}); await flushAsync();
    assert.equal(x.instances[1].config.src, 'https://files.test/new.riv');
    assert.equal(x.instances[1].config.artboard, undefined); assert.equal(x.instances[1].config.stateMachine, undefined);
    assert.equal(x.api.widgetState.pendingInitialValues.score, '12.5');
    await x.callbacks.onValue({rive_file_url: 'https://files.test/invalid.txt'});
    assert.equal(x.instances.length, 2); assert.equal(x.api.widgetState.fileUrl, 'https://files.test/new.riv');
  });

  test('runtime: switching renderer cleans old resources and unlocks after a failed script load', async () => {
    const x = start(), previous = x.instances[0]; let released = 0;
    x.api.audioDecodedCache.a = {unref() {released++;}};
    const failure = x.api.toggleRiveRuntime('canvas');
    assert.equal(previous.cleanups, 1); assert.equal(released, 1);
    assert.equal(x.api.widgetState.r, null); assert.equal(x.api.widgetState.riveReady, false);
    x.scripts[0].onerror(); await assert.rejects(failure, /Failed to load canvas/);
    assert.equal(x.api.widgetState._runtimeSwitching, null);
    const runtime = {}; // Install a fresh mocked browser runtime after its script loads.
    const retry = x.api.toggleRiveRuntime('canvas');
    x.context.window.rive = runtime;
    runtime.Rive = class {};
    const loaded = x.scripts[1].onload(); x.runTimers(50);
    await loaded; await retry;
    assert.equal(x.api.widgetState.runtime, 'canvas'); assert.equal(x.api.widgetState._runtimeSwitching, null);
  });

  test('runtime: concurrent requests for the same renderer share a single script load', async () => {
    const x = createHarness(), a = x.api.toggleRiveRuntime('webgl2'), b = x.api.toggleRiveRuntime('webgl2');
    assert.equal(x.scripts.length, 1);
    x.context.window.rive = {Rive: class {}};
    const loaded = x.scripts[0].onload(); x.runTimers(50);
    await loaded; await Promise.all([a, b]);
    assert.equal(x.scripts.length, 1); assert.equal(x.api.widgetState.runtime, 'webgl2');
  });

  test('canvas and FPS: resize follows widget dimensions and hidden counters ignore later callbacks', async () => {
    const x = start(); x.instances[0].config.onLoad();
    assert.equal(x.elements.get('canvas').width, 1920); assert.equal(x.elements.get('canvas').height, 1080);
    assert.equal(x.instances[0].resizes, 1);
    await x.callbacks.onValue({show_fps: true});
    const overlay = x.elements.get('rive-fps-counter');
    assert.equal(overlay.style.display, 'block');
    x.instances[0].fpsCallback(59.7); assert.equal(overlay.textContent, 'FPS: 60');
    await x.callbacks.onValue({show_fps: false});
    x.instances[0].fpsCallback(10);
    assert.equal(overlay.style.display, 'none'); assert.equal(overlay.textContent, 'FPS: 60');
  });

  test('load failures: only the active load reports its file and artboard context', () => {
    const x = start(); const stale = x.instances[0].config.onLoadError;
    x.api.initializeRive('https://files.test/new.riv');
    stale(Error('old')); assert.equal(x.warnings.length, 0);
    x.instances[1].config.onLoadError(Error('current'));
    assert.equal(x.warnings.length, 1); assert.equal(x.warnings[0][1].fileUrl, 'https://files.test/new.riv');
  });

  test('startup: WebGL script failure falls back to Canvas and retains Singular initial values', async () => {
    const x = createHarness(), runtime = installLifecycleRuntime(x);
    const module = x.fontRuntime;
    x.api.widgetState.runtime = '';
    const initializing = x.callbacks.onInit({rive_renderer: true, rive_file_url: fileUrl, score: '12.5'});
    assert.equal(x.scripts.length, 1); assert.match(x.scripts[0].src, /webgl2/);
    x.scripts[0].onerror(); await flushAsync();
    assert.equal(x.scripts.length, 2); assert.match(x.scripts[1].src, /canvas/);
    x.context.window.rive = module;
    const loaded = x.scripts[1].onload(); x.runTimers(50);
    await loaded; await initializing;
    assert.equal(x.api.widgetState.runtime, 'canvas'); assert.equal(runtime.instances.length, 1);
    assert.equal(runtime.instances[0].config.src, fileUrl);
    assert.equal(x.api.widgetState.pendingInitialValues.score, '12.5');
  });

  test('load watchdog: a stalled load reloads, while a successful load cancels its retry', async () => {
    const x = start();
    x.runTimers(5000); await flushAsync();
    assert.equal(x.instances.length, 2); assert.equal(x.instances[0].cleanups, 1);
    x.instances[1].config.onLoad(); x.runTimers(5000); await flushAsync();
    assert.equal(x.instances.length, 2); assert.equal(x.api.widgetState.riveReady, true);
  });
});

describe('View Models and property IDs', () => {
  test('View Models: discovery uses the bound artboard instance instead of another definition or default', () => {
    const bound = model('Selected', {title: field('string', 'selected')}), x = setupViewModels(bound);
    x.runtime.defaultViewModel = () => ({name: 'Other', defaultInstance() {assert.fail('must retain auto-bound instance');}});
    x.runtime.viewModelByIndex = () => {assert.fail('must not enumerate unrelated definitions for a named instance');};
    const result = discover(x);
    assert.equal(result.defaultVMName, 'Selected');
    assert.equal(result.props.title.accessor, bound.string('title'));
  });

  test('View Models: a missing binding is created only from the selected artboard definition', () => {
    const bound = model('Selected', {title: field('string', 'default')}), x = setupViewModels(bound), bindings = [];
    x.runtime.viewModelInstance = null;
    x.runtime.defaultViewModel = () => ({name: 'Selected', defaultInstance: () => bound, instance() {assert.fail('authored default exists');}});
    x.runtime.bindViewModelInstance = value => bindings.push(value);
    const result = discover(x);
    assert.deepEqual(bindings, [bound]); assert.equal(result.props.title.accessor, bound.string('title'));
  });

  test('View Models: blank instance is a fallback only when the authored default is absent', () => {
    const bound = model('Selected', {title: field('string', '')}), x = setupViewModels(bound);
    x.runtime.viewModelInstance = null;
    x.runtime.defaultViewModel = () => ({name: 'Selected', defaultInstance: () => null, instance: () => bound});
    let binding;
    x.runtime.bindViewModelInstance = value => {binding = value;};
    assert.equal(discover(x).props.title.accessor, bound.string('title')); assert.equal(binding, bound);
  });

  test('View Models: no selected artboard model yields no unrelated artboard controls', () => {
    const x = setupViewModels(model('Main', {}));
    x.runtime.viewModelInstance = null; x.runtime.defaultViewModel = () => null;
    x.runtime.viewModelByIndex = () => {assert.fail('unrelated models must not be exposed');};
    const result = discover(x);
    assert.deepEqual(Object.keys(result.props), []); assert.equal(result.defaultVMName, '');
  });

  test('View Models: older runtimes without the globals API still discover the bound model', () => {
    const x = setupViewModels(model('Main', {score: field('number', 1)}));
    delete x.runtime.globalViewModelNames;
    const result = discover(x);
    assert.deepEqual(Object.keys(result.props), ['score']); assert.deepEqual([...result.globalViewModelNames], []);
  });

  test('View Models: a broken global accessor does not hide working Main or global properties', () => {
    const good = model('Good', {score: field('number', 1)}), x = setupViewModels(model('Main', {title: field('string', '')}), {Good: good});
    x.runtime.globalViewModelNames = () => ['Bad', null, '', 42, 'Good'];
    x.runtime.globalViewModelInstance = name => {if (name === 'Bad') throw Error('unavailable'); return good;};
    const result = discover(x);
    assert.deepEqual(Object.keys(result.props), ['global:Good:score', 'title']);
    assert.deepEqual([...result.globalViewModelNames], ['Good']);
  });

  test('nested View Models: same definition can occur at multiple depths and sibling paths', () => {
    const leaf = model('Node', {score: field('number', 1)});
    const child = model('Node', {score: field('number', 2), child: {type: 'viewModel', instance: leaf}});
    const main = model('Main', {left: {type: 'viewModel', instance: child}, right: {type: 'viewModel', instance: leaf}});
    const x = setupViewModels(main);
    assert.deepEqual(Object.keys(x.discovered.props), ['left/score', 'left/child/score', 'right/score']);
    x.api.updateDynamicProperties({leftscore: '12.5', leftchildscore: '2.25'});
    assert.equal(child.number('score').value, 12.5); assert.equal(leaf.number('score').value, 2.25);
    assert.equal(x.warnings.length, 0);
  });

  test('nested View Models: actual instance cycles stop without hiding safe sibling properties', () => {
    const fields = {title: field('string', 'safe')}, cyclic = model('Loop', fields);
    fields.loop = {type: 'viewModel', instance: cyclic}; cyclic.properties.push({name: 'loop', type: 'viewModel'});
    const x = setupViewModels(cyclic);
    assert.deepEqual(Object.keys(x.discovered.props), ['title']);
    assert.equal(x.warnings.length, 1);
    assert.deepEqual(plain(x.api.readInstanceProperties(cyclic)), {title: 'safe', loop: {}});
  });

  test('nested View Models: native aliases count as cycles even when wrappers differ', () => {
    const alias = model('Loop', {title: field('string', 'alias')});
    const main = model('Main', {title: field('string', 'safe'), loop: {type: 'viewModel', instance: alias}});
    main.nativeInstance.isAliasOf = native => native === alias.nativeInstance;
    const x = setupViewModels(main);
    assert.deepEqual(Object.keys(x.discovered.props), ['title']); assert.equal(x.warnings.length, 1);
  });

  test('nested View Models: an unbound child reports its path but keeps the parent controls', () => {
    const x = setupViewModels(model('Main', {title: field('string', 'safe'), missing: {type: 'viewModel', instance: null}}));
    assert.deepEqual(Object.keys(x.discovered.props), ['title']);
    assert.equal(x.warnings[0][1].path, 'missing');
  });

  test('nested View Models: depth guard bounds discovery and JSON serialization', () => {
    let nested = model('Node', {value: field('number', 1)});
    for (let i = 0; i < 70; i++) nested = model('Node', {value: field('number', i), child: {type: 'viewModel', instance: nested}});
    const x = setupViewModels(nested);
    assert.equal(Object.keys(x.discovered.props).length, 64); assert.equal(x.warnings.length, 1);
    let saved = x.api.readInstanceProperties(nested), levels = 0;
    while ('child' in saved) {levels++; saved = saved.child;}
    assert.equal(levels, 64);
  });

  test('internal properties: internal subtrees stay hidden and all public updates leave them untouched', () => {
    const child = model('Private', {score: field('number', 9)});
    let triggers = 0;
    const main = model('Main', {title: field('string', 'visible'), size__: field('number', 24),
      private__: {type: 'viewModel', instance: child}, refresh__: {type: 'trigger', accessor: {trigger() {triggers++;}}}});
    const x = setupViewModels(main);
    x.api.generateUIModel();
    assert.deepEqual(plain(x.publications[0].fields.map(item => item.id)), ['title']);
    x.api.updateDynamicProperties({size: 0, privateScore: 0, private__score: 0});
    x.api.onSingularButtonClicked('refresh');
    x.api.applyPropsToInstance(main, {size__: 0, private__: {score: 0}, refresh__: true});
    assert.equal(main.number('size__').value, 24); assert.equal(child.number('score').value, 9); assert.equal(triggers, 0);
    assert.deepEqual(plain(x.api.readInstanceProperties(main)), {title: 'visible'});
  });

  test('property IDs: legacy root and nested names preserve capitalization and target only their own accessor', async () => {
    const nested = model('Live', {inOut: field('boolean', false)});
    const main = model('Main', {color1: field('string', 'main'), propertyOfLive: {type: 'viewModel', instance: nested}});
    const x = setupViewModels(main);
    assert.equal(x.discovered.props.color1.fieldId, 'color1');
    assert.equal(x.discovered.props['propertyOfLive/inOut'].fieldId, 'propertyOfLiveinOut');
    await x.api.onSingularValue({propertyofliveinout: true, COLOR1: 'wrong case'});
    assert.equal(nested.boolean('inOut').value, false); assert.equal(main.string('color1').value, 'main');
    await x.api.onSingularValue({propertyOfLiveinOut: true, color1: 'updated'});
    assert.equal(nested.boolean('inOut').value, true); assert.equal(main.string('color1').value, 'updated');
  });

  test('property IDs: numeric suffixes stay unique and stable across discovery order', () => {
    const entries = [['score value', field('number', 1)], ['score-value', field('number', 2)], ['riveartboard', field('string', 'safe')], ['!!!', field('number', 3)]];
    const a = setupViewModels(model('Main', Object.fromEntries(entries)));
    const b = setupViewModels(model('Main', Object.fromEntries([...entries].reverse())));
    const ids = Object.values(a.discovered.props).map(prop => prop.fieldId);
    assert.deepEqual(Object.fromEntries(Object.entries(a.discovered.props).map(([name, prop]) => [name, prop.fieldId])), {
      'score value': 'scorevalue', 'score-value': 'scorevalue2', riveartboard: 'riveartboard2', '!!!': 'riveproperty',
    });
    assert.equal(new Set(ids).size, 4);
    assert.ok(ids.every(id => /^[a-zA-Z0-9]+$/.test(id) && id !== 'riveartboard'));
    for (const key of Object.keys(a.discovered.props)) assert.equal(a.discovered.props[key].fieldId, b.discovered.props[key].fieldId);
    a.api.updateDynamicProperties({scorevalue: '12.5'});
    assert.equal(a.runtime.viewModelInstance.number('score value').value, 12.5);
    assert.equal(a.runtime.viewModelInstance.number('score-value').value, 2);
  });

  test('globals: Model name is dynamic, and Main and globals with matching property names remain independent', async () => {
    const main = model('Main', {score: field('number', 1)}), theme = model('Theme', {score: field('number', 2)});
    const x = setupViewModels(main, {Theme: theme});
    await x.callbacks.onValue({Themescore: '12.5', score: '4'});
    assert.equal(theme.number('score').value, 12.5); assert.equal(main.number('score').value, 4);
    assert.equal(x.discovered.props['global:Theme:score'].fieldId, 'Themescore');
  });

  test('globals: a global-only file is exposed even when the artboard has no View Model', () => {
    const global = model('Theme', {enabled: field('boolean', true)}), x = setupViewModels(model('Main', {}), {Theme: global});
    x.runtime.viewModelInstance = null;
    x.runtime.defaultViewModel = () => ({name: 'Theme', defaultInstance() {assert.fail('must not bind globals as a Main fallback');}});
    const result = discover(x);
    assert.deepEqual(Object.keys(result.props), ['global:Theme:enabled']);
    x.api.generateUIModel(); assert.equal(x.publications.at(-1).groups[0].title, 'Theme');
  });

  test('artboard changes: discovery replaces previous nested metadata and font accessors', () => {
    const oldChild = model('OldChild', {font: field('font', null)});
    const x = setupViewModels(model('Old', {oldChild: {type: 'viewModel', instance: oldChild}}));
    x.runtime.viewModelInstance = model('New', {title: field('string', 'new')});
    x.runtime.defaultViewModel = () => ({name: 'New'});
    discover(x); x.api.generateUIModel();
    assert.deepEqual(Object.keys(x.api.widgetState.vmMetadata), ['']);
    assert.deepEqual(Object.keys(x.api.widgetState.dataBoundFontProperties), []);
    assert.deepEqual(plain(x.publications[0].fields.map(field => field.id)), ['title']);
    assert.deepEqual(plain(x.publications[0].groups.map(group => group.title)), ['New']);
  });

  test('lists: discovery uses the owning nested/global instance rather than the Main list', () => {
    const mainRows = list([row({title: 'main'})]), globalRows = list([row({title: 'global'})]);
    const childRows = list([row({title: 'child'})]);
    const child = model('Child', {rows: {type: 'list', accessor: childRows}});
    const x = setupViewModels(model('Main', {rows: {type: 'list', accessor: mainRows}, child: {type: 'viewModel', instance: child}}),
      {Theme: model('Theme', {rows: {type: 'list', accessor: globalRows}})});
    x.api.updateDynamicProperties({Themerows: [{title: 'global update'}], childrows: [{title: 'child update'}]});
    assert.equal(mainRows.instanceAt(0).string('title').value, 'main');
    assert.equal(globalRows.instanceAt(0).string('title').value, 'global update');
    assert.equal(childRows.instanceAt(0).string('title').value, 'child update');
  });

  test('View Models: unsupported and inaccessible properties do not break valid controls', () => {
    const main = model('Main', {score: field('number', 1), bad: field('image', null), future: {type: 'futureType'}});
    main.image = () => {throw Error('accessor unavailable');};
    const x = setupViewModels(main);
    assert.deepEqual(Object.keys(x.discovered.props), ['score']);
    x.api.generateUIModel(); assert.equal(x.publications[0].fields[0].id, 'score');
  });

  test('triggers: exact registered IDs fire Main, nested and global controls independently', () => {
    const fired = [], trigger = name => ({type: 'trigger', accessor: {trigger() {fired.push(name);}}});
    const child = model('Child', {go: trigger('nested')});
    const x = setupViewModels(model('Main', {go: trigger('main'), child: {type: 'viewModel', instance: child}}),
      {Theme: model('Theme', {go: trigger('global')})});
    for (const id of ['childgo', 'Themego', 'go', 'unknown']) x.callbacks.onButtonClicked(id);
    assert.deepEqual(fired, ['nested', 'global', 'main']);
    x.api.updateDynamicProperties({go: true});
    assert.deepEqual(fired, ['nested', 'global', 'main']);
  });
});
