import { afterEach, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import {
  useVoiceRecorder,
  type VoiceNotice,
  type VoiceTake,
  voiceRecordingSupported,
} from "../src/components/voice-recorder";
import { fakeMicrophone } from "../testing/microphone";

let restore = () => {};
afterEach(() => {
  cleanup();
  restore();
});

function Recorder({
  onRecording,
  onTake,
  onNotice,
}: {
  onRecording?: () => void;
  onTake?: (take: VoiceTake) => void;
  onNotice?: (notice: VoiceNotice) => void;
}) {
  const wave = useRef<HTMLCanvasElement | null>(null);
  const rec = useVoiceRecorder({ onTake: onTake ?? (() => {}), onNotice: onNotice ?? (() => {}), onRecording }, wave);
  return (
    <div>
      <button type="button" {...rec.micProps}>
        Gravar
      </button>
      <button type="button" onClick={rec.togglePause}>
        Pausar
      </button>
      <button type="button" onClick={() => void rec.send()}>
        Enviar
      </button>
      <output>{rec.phase}</output>
    </div>
  );
}

async function recordAndSend() {
  await act(async () => {
    fireEvent.pointerDown(screen.getByRole("button", { name: "Gravar" }), { button: 0 });
    fireEvent.pointerUp(window);
  });
  await act(() => Bun.sleep(800));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Enviar" }));
  });
  await act(() => Bun.sleep(20));
}

const wait = (ms: number) => act(() => Bun.sleep(ms));

test("“gravando áudio…”: told when it starts and each second it records, never while paused", async () => {
  restore = fakeMicrophone();
  let told = 0;
  render(<Recorder onRecording={() => told++} />);
  expect(told).toBe(0);
  // A click (no hold) records hands free.
  await act(async () => {
    fireEvent.pointerDown(screen.getByRole("button", { name: "Gravar" }), { button: 0 });
    fireEvent.pointerUp(window);
  });
  await wait(100);
  expect(screen.getByRole("status").textContent).toBe("rec");
  const started = told;
  expect(started).toBeGreaterThan(0);
  await wait(1100);
  expect(told).toBeGreaterThan(started);
  // Paused: nothing, however long.
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Pausar" })));
  expect(screen.getByRole("status").textContent).toBe("paused");
  const paused = told;
  await wait(1200);
  expect(told).toBe(paused);
  // Going on tells it again at once.
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Pausar" })));
  await wait(50);
  expect(told).toBeGreaterThan(paused);
}, 10_000);

test("an engine that encodes nothing: no take is sent, the notice says so, and recording starts again", async () => {
  restore = fakeMicrophone({ silent: true });
  const takes: VoiceTake[] = [];
  const notices: VoiceNotice[] = [];
  render(<Recorder onTake={(take) => takes.push(take)} onNotice={(notice) => notices.push(notice)} />);
  await recordAndSend();
  expect(takes).toEqual([]);
  expect(notices).toEqual(["noEncoding"]);
  expect(screen.getByRole("status").textContent).toBe("idle");
  // The failed take left nothing wedged: a second attempt runs the same way.
  await recordAndSend();
  expect(takes).toEqual([]);
  expect(notices).toEqual(["noEncoding", "noEncoding"]);
}, 10_000);

test("bytes nothing here can decode still go: listening back fails, sending does not", async () => {
  restore = fakeMicrophone({ undecodable: true });
  const takes: VoiceTake[] = [];
  const notices: VoiceNotice[] = [];
  render(<Recorder onTake={(take) => takes.push(take)} onNotice={(notice) => notices.push(notice)} />);
  await recordAndSend();
  expect(notices).toEqual([]);
  expect(takes).toHaveLength(1);
  expect(takes[0]?.blob.size).toBeGreaterThan(0);
}, 10_000);

test("an AudioContext that will not open stops the microphone tracks and leaves the composer idle", async () => {
  const stops = { count: 0 };
  restore = fakeMicrophone({ contextThrows: true, trackStops: stops });
  const takes: VoiceTake[] = [];
  const notices: VoiceNotice[] = [];
  render(<Recorder onTake={(take) => takes.push(take)} onNotice={(notice) => notices.push(notice)} />);
  await recordAndSend();
  expect(takes).toEqual([]);
  expect(notices).toEqual(["failed"]);
  expect(stops.count).toBeGreaterThan(0);
  expect(screen.getByRole("status").textContent).toBe("idle");
}, 10_000);

test("an encoder error mid-take is not sent, even with bytes before it", async () => {
  restore = fakeMicrophone({ errors: true });
  const takes: VoiceTake[] = [];
  const notices: VoiceNotice[] = [];
  render(<Recorder onTake={(take) => takes.push(take)} onNotice={(notice) => notices.push(notice)} />);
  await recordAndSend();
  expect(takes).toEqual([]);
  expect(notices).toEqual(["noEncoding"]);
}, 10_000);

test("a good take still goes, and the microphone is asked for a rate it can report", async () => {
  const asked: { audio?: unknown } = {};
  restore = fakeMicrophone({ constraints: asked });
  const takes: VoiceTake[] = [];
  const notices: VoiceNotice[] = [];
  render(<Recorder onTake={(take) => takes.push(take)} onNotice={(notice) => notices.push(notice)} />);
  await recordAndSend();
  expect(notices).toEqual([]);
  expect(takes).toHaveLength(1);
  expect(takes[0]?.blob.size).toBeGreaterThan(0);
  expect(asked.audio).toMatchObject({ sampleRate: { ideal: 48000 } });
  expect(voiceRecordingSupported()).toBe(true);
}, 10_000);

test("with no supported type the microphone never opens: the notice explains, and support still follows the APIs", async () => {
  const asked: { audio?: unknown } = {};
  restore = fakeMicrophone({ noTypes: true, constraints: asked });
  // The button stays (the APIs exist); the empty claim is answered at press time, not by hiding it.
  expect(voiceRecordingSupported()).toBe(true);
  const takes: VoiceTake[] = [];
  const notices: VoiceNotice[] = [];
  render(<Recorder onTake={(take) => takes.push(take)} onNotice={(notice) => notices.push(notice)} />);
  await recordAndSend();
  expect(takes).toEqual([]);
  expect(notices).toEqual(["noEncoding"]);
  expect(asked.audio).toBeUndefined();
  expect(screen.getByRole("status").textContent).toBe("idle");
}, 10_000);
