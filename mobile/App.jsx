/**
 * Riding Mode, as little of it as proves the wiring works.
 *
 * This is deliberately not the whole web UI. What it demonstrates is the only
 * thing in doubt: that the shared conversation machine drives native drivers
 * without modification. The map, the demo panel, saved places and telemetry
 * are all still to come - they are ordinary React work, and none of them is
 * where the risk is.
 *
 * NFR-06: no action needs more than one tap, and the button is at least a
 * quarter of the screen.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, SafeAreaView, StatusBar, StyleSheet, Text, View } from 'react-native';
import { useKeepAwake } from 'expo-keep-awake';

import { createMachine, createListener, createSpeaker, STATES } from './src/shared.js';
import { recordUtterance } from './src/voice/recorder.js';
import { listenOnce, requestPermissions } from './src/voice/speech.js';
import * as chime from './src/voice/chime.js';

const API_BASE = process.env.EXPO_PUBLIC_API_BASE || 'http://10.0.2.2:8787';

/** Minimal client. Mirrors web/src/api.js; share it once the Blob/uri split is settled. */
const api = {
  async transcribe(file, { vocabulary = [], signal } = {}) {
    const fd = new FormData();
    // React Native posts a file descriptor, not a Blob - see recorder.js.
    fd.append('audio', file);
    fd.append('vocabulary', JSON.stringify(vocabulary));
    const r = await fetch(`${API_BASE}/stt`, { method: 'POST', body: fd, signal });
    if (!r.ok) throw Object.assign(new Error(`stt ${r.status}`), { status: r.status, body: await r.json().catch(() => ({})) });
    return r.json();
  },
};

const LABEL = {
  [STATES.IDLE]: 'Tap to speak',
  [STATES.LISTENING]: 'Listening',
  [STATES.THINKING]: 'Thinking',
  [STATES.ANSWERING]: 'Answering',
};

export default function App() {
  useKeepAwake(); // a phone that sleeps mid-ride cannot be woken with gloves on

  const [state, setState] = useState(STATES.IDLE);
  const [transcript, setTranscript] = useState('');
  const [answer, setAnswer] = useState('');
  const [degraded, setDegraded] = useState(null);

  useEffect(() => { requestPermissions(); }, []);

  const machine = useMemo(() => {
    // The speaker and listener are the SHARED policy modules. Only the
    // drivers handed to them are native - which is the whole argument for
    // React Native in one object literal.
    const speaker = createSpeaker();
    const listener = createListener({
      speaker,
      recordUtterance,
      listenOnce,
      transcribe: (file, o) => api.transcribe(file, o),
      getLanguages: () => ({ primary: 'en-IN', secondary: 'ta-IN' }),
      getVocabulary: () => [],
      getGeminiAvailable: () => true,
      onDegraded: setDegraded,
      onPartial: setTranscript,
    });

    return createMachine({
      speaker,
      listener,
      getContext: () => ({ progressM: 0, progressS: 0, speedKmh: 0, mode: 'city' }),
      getLanguages: () => ({ primary: 'en-IN', secondary: 'ta-IN' }),
      getConfirmTranscript: () => 'unsure',
      onState: setState,
      onTranscript: (t) => setTranscript(t),
      onDegraded: setDegraded,
      onError: (m) => setDegraded({ reason: 'mic_error', detail: m }),
    });
  }, []);

  useEffect(() => { setAnswer(machine.lastSpokenText); }, [state, machine]);

  const onPress = useCallback(() => {
    chime.unlockAudio();
    if (machine.state === STATES.IDLE) machine.start({ trigger: 'tap' });
    else machine.cancel(); // a press mid-turn means stop (FR-19)
  }, [machine]);

  const busy = state !== STATES.IDLE;

  return (
    <SafeAreaView style={styles.screen}>
      <StatusBar barStyle="light-content" />

      {degraded ? (
        <View style={styles.banner}>
          <Text style={styles.bannerText}>{degraded.detail || degraded.reason}</Text>
        </View>
      ) : null}

      <View style={styles.readout}>
        <Text style={styles.label}>{LABEL[state]}</Text>
        {transcript ? <Text style={styles.transcript}>{transcript}</Text> : null}
        {answer ? <Text style={styles.answer}>{answer}</Text> : null}
      </View>

      <Pressable
        onPress={onPress}
        style={[styles.button, busy && styles.buttonBusy]}
        accessibilityLabel={LABEL[state]}
      >
        <Text style={styles.buttonText}>{busy ? 'Stop' : 'Ask'}</Text>
      </Pressable>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#000', padding: 20, justifyContent: 'space-between' },
  banner: { backgroundColor: '#3b2a06', borderRadius: 12, padding: 12 },
  bannerText: { color: '#fcd34d', fontSize: 15 },
  readout: { flex: 1, justifyContent: 'center' },
  label: { color: '#94a3b8', fontSize: 20, marginBottom: 12 },
  transcript: { color: '#e2e8f0', fontSize: 26, marginBottom: 16 },
  answer: { color: '#4ade80', fontSize: 30, fontWeight: '600' },
  // NFR-06: at least 25% of the screen, reachable with one gloved thumb.
  button: { backgroundColor: '#15803d', borderRadius: 24, height: 180, alignItems: 'center', justifyContent: 'center' },
  buttonBusy: { backgroundColor: '#b91c1c' },
  buttonText: { color: '#fff', fontSize: 40, fontWeight: '700' },
});
