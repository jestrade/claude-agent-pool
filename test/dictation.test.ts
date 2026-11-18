import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

// Runs the Voice section of public/app.js against a fake browser, so the
// dictation flow can be driven event by event.

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const start = source.indexOf('// ── Voice');
const end = source.indexOf("\nif (!Recognition) {");
assert.ok(start > 0 && end > start, 'Voice section found in public/app.js');
const voiceSection = source.slice(start, end);

class FakeRecognition {
  static instances: FakeRecognition[] = [];
  continuous = false;
  interimResults = false;
  lang = '';
  started = 0;
  stopCalls = 0;
  abortCalls = 0;
  stopRequested?: boolean;
  onresult: ((e: unknown) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onend: (() => void) | null = null;
  constructor() { FakeRecognition.instances.push(this); }
  start() { this.started++; }
  stop() { this.stopCalls++; }
  abort() { this.abortCalls++; }
}

type Result = { isFinal: boolean; 0: { transcript: string }; length: number };
const res = (transcript: string, isFinal: boolean): Result => ({ isFinal, 0: { transcript }, length: 1 });

function makeEnv(opts: { speechSupported?: boolean } = {}) {
  FakeRecognition.instances = [];
  const els: Record<string, any> = {};
  const el = (id: string) => (els[id] ??= {
    id, value: '', textContent: '', attrs: {} as Record<string, string>,
    classes: new Set<string>(), submits: 0,
    classList: { toggle(c: string, on: boolean) { on ? el(id).classes.add(c) : el(id).classes.delete(c); } },
    setAttribute(k: string, v: string) { el(id).attrs[k] = v; },
    getAttribute(k: string) { return el(id).attrs[k]; },
    addEventListener() {},
    requestSubmit() { el(id).submits++; },
    focus() { el(id).focused = (el(id).focused ?? 0) + 1; },
  });
  const speech = { cancels: 0, speaking: false, cancel() { speech.cancels++; } };
  const windowObj: Record<string, unknown> = { speechSynthesis: speech };
  if (opts.speechSupported !== false) windowObj.SpeechRecognition = FakeRecognition;
  const ctx: Record<string, any> = {
    window: windowObj,
    navigator: { language: 'en-US' },
    localStorage: { getItem: () => null, setItem() {} },
    document: { getElementById: el, addEventListener() {} },
    $: (id: string) => el(id),
    speechSynthesis: speech,
    updateOffice() {},
    voiceState: { listening: false },
    speak() {},
    syncClear() {},
  };
  vm.createContext(ctx);
  for (const id of ['mic', 'hint', 'input', 'composer']) el(id);
  vm.runInContext(
    voiceSection + `
;globalThis.__api = {
  toggleMic,
  get recognition() { return recognition; },
  get speakReplies() { return speakReplies; },
};`,
    ctx,
  );
  return { ctx, els, speech, api: ctx.__api as { toggleMic(): void; recognition: any } };
}

const current = (ctxEls: Record<string, any>) => ctxEls.mic;

test('dictation starts with continuous recognition and listening on', () => {
  const { els, speech, api } = makeEnv();
  api.toggleMic();
  assert.equal(FakeRecognition.instances.length, 1);
  const rec = FakeRecognition.instances[0];
  assert.equal(rec.continuous, true, 'criterion 1');
  assert.equal(rec.started, 1);
  assert.equal(speech.cancels, 1, 'criterion 9: speech output cancelled at start');
  assert.equal(current(els).attrs['aria-pressed'], 'true');
  assert.equal(els.mic.textContent, 'Listening…');
});

test('criterion 2: a pause (no event) keeps the session and the listening state', () => {
  const { els, api } = makeEnv();
  els.input.value = '';
  api.toggleMic();
  const rec = FakeRecognition.instances[0];
  rec.onresult!({ results: [res('hello there', true)] });
  // silence: nothing happens, no end event
  assert.equal(FakeRecognition.instances.length, 1, 'no restart needed on pause');
  assert.equal(rec.stopCalls, 0);
  assert.equal(els.composer.submits, 0, 'pause does not submit');
  assert.equal(els.mic.attrs['aria-pressed'], 'true');
  assert.equal(els.input.value, 'hello there');
});

test('criterion 4: interim and final text appear after existing text', () => {
  const { els, api } = makeEnv();
  els.input.value = 'Existing note';
  api.toggleMic();
  const rec = FakeRecognition.instances[0];
  rec.onresult!({ results: [res('first part ', true), res('and more', false)] });
  assert.equal(els.input.value, 'Existing note first part and more');
  rec.onresult!({ results: [res('first part ', true), res('and more words', false)] });
  assert.equal(els.input.value, 'Existing note first part and more words');
});

test('criterion 3: browser-ended session restarts, keeps text, no duplication, no submit', () => {
  const { els, api } = makeEnv();
  els.input.value = 'Before';
  api.toggleMic();
  const first = FakeRecognition.instances[0];
  first.onresult!({ results: [res('one two', true)] });
  first.onend!(); // browser timeout, user did not ask to stop
  assert.equal(FakeRecognition.instances.length, 2, 'restarted');
  const second = FakeRecognition.instances[1];
  assert.equal(second.continuous, true);
  assert.equal(second.started, 1);
  assert.equal(els.mic.attrs['aria-pressed'], 'true', 'listening stays on');
  assert.equal(els.input.value, 'Before one two', 'kept text, nothing duplicated');
  assert.equal(els.composer.submits, 0, 'restart does not submit');
  // New session: results restart from index 0 in the browser.
  second.onresult!({ results: [res('three', true)] });
  assert.equal(els.input.value, 'Before one two three');
  second.onresult!({ results: [res('three', true), res(' four', false)] });
  assert.equal(els.input.value, 'Before one two three four');
  // A second automatic restart keeps accumulating.
  second.onend!();
  assert.equal(FakeRecognition.instances.length, 3);
  FakeRecognition.instances[2].onresult!({ results: [res('five', true)] });
  assert.equal(els.input.value, 'Before one two three four five');
  assert.equal(els.composer.submits, 0);
});

test('criterion 5 and 6: pressing the mic again stops and keeps the text for the user to send', () => {
  const { els, api } = makeEnv();
  els.input.value = '';
  api.toggleMic();
  const rec = FakeRecognition.instances[0];
  rec.onresult!({ results: [res('send this', true)] });
  api.toggleMic(); // second press
  assert.equal(rec.stopCalls, 1, 'stop called, not abort');
  assert.equal(rec.abortCalls, 0, 'text is not discarded by abort');
  rec.onend!(); // browser finishes after stop
  assert.equal(FakeRecognition.instances.length, 1, 'no restart after explicit stop');
  assert.equal(els.mic.attrs['aria-pressed'], 'false');
  assert.equal(els.mic.textContent, 'Speak');
  assert.equal(els.input.value, 'send this', 'text stays in the input');
  assert.equal(els.composer.submits, 0, 'nothing is sent until the user presses Send');
  assert.equal(api.recognition, null);
});

test('criterion 6: stopping with no dictated text does not submit', () => {
  const { els, api } = makeEnv();
  els.input.value = 'typed earlier';
  api.toggleMic();
  api.toggleMic();
  FakeRecognition.instances[0].onend!();
  assert.equal(els.composer.submits, 0);
  assert.equal(els.input.value, 'typed earlier');
});

test('criterion 6: stop after an automatic restart keeps everything dictated, unsent', () => {
  const { els, api } = makeEnv();
  api.toggleMic();
  FakeRecognition.instances[0].onresult!({ results: [res('alpha', true)] });
  FakeRecognition.instances[0].onend!(); // automatic restart
  FakeRecognition.instances[1].onresult!({ results: [res('beta', true)] });
  api.toggleMic(); // stop
  FakeRecognition.instances[1].onend!();
  assert.equal(els.input.value, 'alpha beta');
  assert.equal(els.composer.submits, 0);
});

test('criterion 7: hint while listening says recording continues until pressed again', () => {
  const { els, api } = makeEnv();
  api.toggleMic();
  assert.equal(els.hint.textContent, 'Listening. It keeps recording through pauses; press again to stop, then press Send.');
  assert.doesNotMatch(els.hint.textContent, /when you stop|cancel/i);
});

test('criterion 7: hint returns to the default after stopping', () => {
  const { els, api } = makeEnv();
  api.toggleMic();
  api.toggleMic();
  FakeRecognition.instances[0].onend!();
  assert.equal(els.hint.textContent, '');
});

test('criterion 8: not-allowed error stops dictation with its message and no restart', () => {
  const { els, api } = makeEnv();
  api.toggleMic();
  const rec = FakeRecognition.instances[0];
  rec.onerror!({ error: 'not-allowed' });
  rec.onend!();
  assert.equal(FakeRecognition.instances.length, 1, 'no restart on error');
  assert.equal(els.hint.textContent, 'Allow this page to use the microphone to dictate.');
  assert.equal(els.mic.attrs['aria-pressed'], 'false');
  assert.equal(els.composer.submits, 0);
});

test('criterion 8: error after dictated text stops and does not send', () => {
  const { els, api } = makeEnv();
  api.toggleMic();
  const rec = FakeRecognition.instances[0];
  rec.onresult!({ results: [res('partial', true)] });
  rec.onerror!({ error: 'network' });
  rec.onend!();
  assert.equal(FakeRecognition.instances.length, 1);
  assert.equal(els.composer.submits, 0, 'no send on error');
  assert.equal(els.hint.textContent, 'Dictation needs an internet connection in this browser.');
  assert.equal(els.input.value, 'partial', 'text kept');
});

test('criterion 8: no-speech during an automatic restart is not shown', () => {
  const { els, api } = makeEnv();
  api.toggleMic();
  const first = FakeRecognition.instances[0];
  first.onresult!({ results: [res('something', true)] });
  first.onend!(); // restart
  const second = FakeRecognition.instances[1];
  second.onerror!({ error: 'no-speech' });
  second.onend!();
  assert.equal(FakeRecognition.instances.length, 3, 'restarted again');
  assert.equal(els.hint.textContent, 'Listening. It keeps recording through pauses; press again to stop, then press Send.');
  assert.equal(els.mic.attrs['aria-pressed'], 'true');
});

test('criterion 8: no-speech when nothing was said in the whole session is shown', () => {
  const { els, api } = makeEnv();
  api.toggleMic();
  const rec = FakeRecognition.instances[0];
  rec.onerror!({ error: 'no-speech' });
  rec.onend!();
  assert.equal(FakeRecognition.instances.length, 1, 'no restart');
  assert.equal(els.hint.textContent, "I didn't hear you. Press Speak and try again.");
});

test('criterion 9: Alt+M shortcut is wired to the same toggle', () => {
  // The keydown listener is outside the extracted section; check the source wiring.
  assert.match(source, /e\.altKey && e\.code === 'KeyM'[\s\S]*?toggleMic\(\)/);
  assert.match(source, /\$\('mic'\)\.addEventListener\('click', toggleMic\)/);
});

test('criterion 9: unsupported browser leaves the toggle inert', () => {
  const { api, els } = makeEnv({ speechSupported: false });
  api.toggleMic();
  assert.equal(FakeRecognition.instances.length, 0);
  assert.equal(els.mic.attrs['aria-pressed'], undefined, 'no listening state touched');
});
