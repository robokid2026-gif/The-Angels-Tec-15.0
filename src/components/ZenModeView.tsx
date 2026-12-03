import React, { useEffect, useRef, useState } from "react";
import { Pause, Play, Volume2, VolumeX, Wind } from "lucide-react";
import type { CompanionMode, ZenCadenceId, ZenSoundPreset } from "../types";
import { soundEffects } from "../utils/soundEffects";
import {
  evaluateBreathCycle,
  ZEN_CADENCES,
  zenAudio,
} from "../utils/zenAudio";

interface ZenModeViewProps {
  companionMode: CompanionMode;
  cadenceId: ZenCadenceId;
  zenStartedAt: number;
  isSoundMuted: boolean;
  isMobileLayout?: boolean;
  onChangeCadence: (cadence: ZenCadenceId) => void;
}

const SOUND_PRESETS: Array<{ id: ZenSoundPreset; label: string }> = [
  { id: "celestial", label: "Celestial Pad" },
  { id: "ocean", label: "Ocean Breath" },
  { id: "rain", label: "Twilight Rain" },
];

function formatDuration(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = Math.floor(totalSeconds % 60);
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export const ZenModeView: React.FC<ZenModeViewProps> = ({
  companionMode,
  cadenceId,
  zenStartedAt,
  isSoundMuted,
  isMobileLayout = false,
  onChangeCadence,
}) => {
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [soundPreset, setSoundPreset] = useState<ZenSoundPreset>("celestial");
  const [volume, setVolume] = useState(0.55);
  const [breathLabel, setBreathLabel] = useState("Breathe In");
  const [secondsLeft, setSecondsLeft] = useState(6);
  const [breathPhase, setBreathPhase] = useState<
    "inhale" | "holdIn" | "exhale" | "holdOut"
  >("inhale");
  const [sessionSeconds, setSessionSeconds] = useState(0);

  const outerRingRef = useRef<HTMLDivElement | null>(null);
  const innerRingRef = useRef<HTMLDivElement | null>(null);
  const haloGlowRef = useRef<HTMLDivElement | null>(null);
  const worldRef = useRef<HTMLDivElement | null>(null);

  const cadenceRef = useRef(cadenceId);
  cadenceRef.current = cadenceId;
  const startedAtRef = useRef(zenStartedAt);
  startedAtRef.current = zenStartedAt;
  const volumeRef = useRef(volume);
  volumeRef.current = volume;

  // Start / stop procedural ambient soundscape cleanly
  useEffect(() => {
    zenAudio.setMuted(isSoundMuted || !soundEnabled);
  }, [isSoundMuted, soundEnabled]);

  useEffect(() => {
    if (soundEnabled && !isSoundMuted) {
      zenAudio.start(soundPreset, volumeRef.current);
    } else {
      zenAudio.stop();
    }
    return () => {
      zenAudio.stop();
    };
  }, [soundEnabled, soundPreset, isSoundMuted]);

  useEffect(() => {
    zenAudio.setVolume(volume);
  }, [volume]);

  // Synchronized 60fps breathing aura & ambient sound modulation loop
  useEffect(() => {
    let rafId = 0;
    const mountTime = performance.now();
    let lastLabel = "";
    let lastSec = -1;
    let lastPhase = "";
    let lastSessionSec = -1;

    const loop = (now: number) => {
      const cfg = ZEN_CADENCES[cadenceRef.current] ?? ZEN_CADENCES.coherent;
      const elapsedSec = Math.max(0, (now - startedAtRef.current) / 1000);
      const breath = evaluateBreathCycle(elapsedSec, cfg);

      const outerScale = 0.84 + breath.expansion * 0.56;
      const innerScale = 0.88 + breath.expansion * 0.42;
      const glowOpacity = 0.24 + breath.expansion * 0.42;

      if (outerRingRef.current) {
        outerRingRef.current.style.transform = `scale(${outerScale.toFixed(4)})`;
        outerRingRef.current.style.opacity = (0.38 + breath.expansion * 0.42).toFixed(3);
      }
      if (innerRingRef.current) {
        innerRingRef.current.style.transform = `scale(${innerScale.toFixed(4)})`;
        innerRingRef.current.style.opacity = (0.45 + breath.expansion * 0.45).toFixed(3);
      }
      if (haloGlowRef.current) {
        haloGlowRef.current.style.transform = `scale(${(0.9 + breath.expansion * 0.48).toFixed(4)})`;
        haloGlowRef.current.style.opacity = glowOpacity.toFixed(3);
      }
      if (worldRef.current) {
        const worldScale = 0.94 + breath.expansion * 0.14;
        worldRef.current.style.transform = `scale(${worldScale.toFixed(4)})`;
      }

      zenAudio.setBreathFactor(breath.expansion);

      if (breath.label !== lastLabel) {
        lastLabel = breath.label;
        setBreathLabel(breath.label);
      }
      if (breath.secondsRemaining !== lastSec) {
        lastSec = breath.secondsRemaining;
        setSecondsLeft(breath.secondsRemaining);
      }
      if (breath.phase !== lastPhase) {
        lastPhase = breath.phase;
        setBreathPhase(breath.phase);
      }

      const sessSec = Math.floor((now - mountTime) / 1000);
      if (sessSec !== lastSessionSec) {
        lastSessionSec = sessSec;
        setSessionSeconds(sessSec);
      }

      rafId = window.requestAnimationFrame(loop);
    };

    rafId = window.requestAnimationFrame(loop);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  const cadence = ZEN_CADENCES[cadenceId] ?? ZEN_CADENCES.coherent;
  const isAD = companionMode === "angels-demons";

  return (
    <div
      className={`relative w-full h-full overflow-hidden flex flex-col justify-between select-none transition-colors duration-700 ${
        isAD
          ? "bg-[radial-gradient(circle_at_50%_42%,#241B29_0%,#141522_52%,#0B0F1A_100%)] text-amber-50"
          : "bg-[radial-gradient(circle_at_50%_42%,#102A43_0%,#0B1D33_54%,#061322_100%)] text-sky-50"
      }`}
    >
      {/* Top Sanctuary Header */}
      <div
        className={`relative z-10 flex items-center justify-between gap-3 ${
          isMobileLayout ? "px-4 pt-3" : "px-6 pt-4"
        }`}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${
              isAD
                ? "bg-amber-400/15 text-amber-200 border border-amber-300/25"
                : "bg-sky-400/15 text-sky-200 border border-sky-300/25"
            }`}
          >
            <Wind className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <h1 className="font-display text-sm sm:text-base font-semibold tracking-tight truncate">
              Zen Sanctuary
            </h1>
            <p className="text-xs text-slate-300/85 truncate">
              {cadence.subtitle}
            </p>
          </div>
        </div>

        <div className="text-right shrink-0">
          <div className="text-[11px] text-slate-400">Session</div>
          <div className="font-mono-nums text-sm font-medium text-sky-100">
            {formatDuration(sessionSeconds)}
          </div>
        </div>
      </div>

      {/* Central Breathing Aura Field with the World at the exact center of the breathing circles */}
      <div className="relative flex-1 flex items-center justify-center px-4 pb-16 sm:pb-20 pointer-events-none">
        <div className="relative w-56 h-56 sm:w-64 sm:h-64 flex items-center justify-center">
          <div
            ref={haloGlowRef}
            className={`absolute inset-0 rounded-full blur-2xl will-change-transform ${
              isAD
                ? "bg-[radial-gradient(circle,rgba(251,191,36,0.34)_0%,rgba(244,63,94,0.12)_55%,transparent_75%)]"
                : "bg-[radial-gradient(circle,rgba(125,211,252,0.42)_0%,rgba(56,189,248,0.14)_55%,transparent_75%)]"
            }`}
          />
          <div
            ref={outerRingRef}
            className={`absolute inset-2 rounded-full border will-change-transform ${
              isAD ? "border-amber-300/40" : "border-sky-300/40"
            }`}
          />
          <div
            ref={innerRingRef}
            className={`absolute inset-8 rounded-full border will-change-transform ${
              isAD ? "border-amber-200/50" : "border-cyan-200/50"
            }`}
          />

          {/* Centered Planet Earth / World Globe */}
          <div
            ref={worldRef}
            data-zen-world-center="true"
            aria-label="Planet Earth at the center of the breathing circles"
            className="relative z-10 w-24 h-24 sm:w-28 sm:h-28 rounded-full flex items-center justify-center will-change-transform"
          >
            <div
              className={`absolute -inset-2 rounded-full blur-md ${
                isAD
                  ? "bg-amber-300/25"
                  : "bg-sky-300/30"
              }`}
            />
            <svg
              viewBox="0 0 120 120"
              className="relative w-full h-full drop-shadow-[0_0_22px_rgba(56,189,248,0.45)]"
              role="img"
              aria-hidden="true"
            >
              <defs>
                <radialGradient id="zenOceanGrad" cx="35%" cy="30%" r="72%">
                  <stop offset="0%" stopColor="#67E8F9" />
                  <stop offset="45%" stopColor="#0284C7" />
                  <stop offset="85%" stopColor="#0C4A6E" />
                  <stop offset="100%" stopColor="#082F49" />
                </radialGradient>
                <linearGradient id="zenLandGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stopColor="#A7F3D0" />
                  <stop offset="55%" stopColor="#34D399" />
                  <stop offset="100%" stopColor="#059669" />
                </linearGradient>
                <linearGradient id="zenAtmosphereGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stopColor="rgba(224,242,254,0.65)" />
                  <stop offset="50%" stopColor="rgba(56,189,248,0.12)" />
                  <stop offset="100%" stopColor="rgba(2,132,199,0.0)" />
                </linearGradient>
                <clipPath id="zenGlobeClip">
                  <circle cx="60" cy="60" r="48" />
                </clipPath>
              </defs>

              {/* Outer atmospheric rim */}
              <circle
                cx="60"
                cy="60"
                r="51"
                fill="none"
                stroke={isAD ? "rgba(253,224,71,0.45)" : "rgba(125,211,252,0.55)"}
                strokeWidth="2"
              />

              {/* Ocean sphere */}
              <circle cx="60" cy="60" r="48" fill="url(#zenOceanGrad)" />

              <g clipPath="url(#zenGlobeClip)">
                {/* Subtle latitude / longitude grid */}
                <ellipse
                  cx="60"
                  cy="60"
                  rx="24"
                  ry="48"
                  fill="none"
                  stroke="rgba(186,230,253,0.16)"
                  strokeWidth="0.9"
                />
                <line
                  x1="12"
                  y1="60"
                  x2="108"
                  y2="60"
                  stroke="rgba(186,230,253,0.18)"
                  strokeWidth="0.9"
                />
                <ellipse
                  cx="60"
                  cy="38"
                  rx="43"
                  ry="10"
                  fill="none"
                  stroke="rgba(186,230,253,0.12)"
                  strokeWidth="0.8"
                />
                <ellipse
                  cx="60"
                  cy="82"
                  rx="43"
                  ry="10"
                  fill="none"
                  stroke="rgba(186,230,253,0.12)"
                  strokeWidth="0.8"
                />

                {/* North & South Americas */}
                <path
                  d="M27,25 C34,21 44,23 47,29 C50,35 44,41 42,46 C40,51 45,53 43,57 C41,60 36,58 34,54 C31,49 26,46 25,40 C24,33 22,29 27,25 Z"
                  fill="url(#zenLandGrad)"
                  opacity="0.94"
                />
                <path
                  d="M41,61 C47,60 54,65 55,73 C56,82 50,92 45,98 C42,95 40,86 41,79 C42,72 37,65 41,61 Z"
                  fill="url(#zenLandGrad)"
                  opacity="0.92"
                />

                {/* Europe, Africa & Asia */}
                <path
                  d="M61,24 C70,21 84,24 93,31 C99,36 101,45 96,52 C92,58 84,59 79,55 C75,51 74,47 69,47 C64,47 60,42 61,36 C61,31 57,26 61,24 Z"
                  fill="url(#zenLandGrad)"
                  opacity="0.93"
                />
                <path
                  d="M60,49 C68,47 76,52 79,60 C82,67 77,79 71,85 C67,88 63,83 62,76 C61,68 55,61 56,55 C57,51 58,50 60,49 Z"
                  fill="url(#zenLandGrad)"
                  opacity="0.9"
                />
                {/* Australia */}
                <path
                  d="M87,71 C93,69 100,72 101,78 C101,83 95,86 90,84 C85,82 84,74 87,71 Z"
                  fill="url(#zenLandGrad)"
                  opacity="0.9"
                />

                {/* Polar ice caps */}
                <ellipse cx="60" cy="13" rx="22" ry="5" fill="#F0F9FF" opacity="0.72" />
                <ellipse cx="60" cy="107" rx="24" ry="5" fill="#F0F9FF" opacity="0.68" />

                {/* Serene cloud wisps */}
                <path
                  d="M22,49 C31,45 43,47 52,51 C44,53 31,53 22,49 Z"
                  fill="#FFFFFF"
                  opacity="0.34"
                />
                <path
                  d="M64,34 C74,31 87,33 97,38 C87,39 74,38 64,34 Z"
                  fill="#FFFFFF"
                  opacity="0.3"
                />
                <path
                  d="M48,74 C60,71 73,73 82,77 C71,79 58,78 48,74 Z"
                  fill="#FFFFFF"
                  opacity="0.26"
                />

                {/* Atmospheric crescent highlight & soft night-side terminator */}
                <circle cx="60" cy="60" r="48" fill="url(#zenAtmosphereGrad)" />
                <path
                  d="M60,12 A48,48 0 0,1 60,108 A36,48 0 0,0 60,12 Z"
                  fill="#04182B"
                  opacity="0.24"
                />
              </g>
            </svg>
          </div>

          {/* Calm Phase & Countdown Guidance anchored below the centered circles */}
          <div className="absolute top-full mt-5 sm:mt-7 left-1/2 -translate-x-1/2 w-[min(92vw,28rem)] text-center space-y-1">
            <div className="font-display text-xl sm:text-2xl font-semibold tracking-tight text-white">
              {breathLabel}
            </div>
            <div className="flex items-center justify-center gap-2 text-xs sm:text-sm text-sky-200/80">
              <span className="font-mono-nums font-medium text-white">
                {secondsLeft}s
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {breathPhase === "inhale"
                  ? "Feel your shoulders soften"
                  : breathPhase === "holdIn"
                    ? "Rest at the top of the breath"
                    : breathPhase === "exhale"
                      ? "Let tension drift away"
                      : "Quiet stillness"}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Bottom Minimalist Control Bar */}
      <div
        className={`relative z-20 ${
          isMobileLayout ? "px-3 pb-3" : "px-6 pb-5"
        } flex justify-center`}
      >
        <div className="w-full max-w-3xl rounded-2xl bg-[#0D1E31]/90 border border-white/12 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5 shadow-lg">
          {/* Cadence Switcher */}
          <div
            role="group"
            aria-label="Breathing cadence"
            className="inline-flex items-center p-0.5 rounded-xl bg-white/8 border border-white/10"
          >
            {(Object.keys(ZEN_CADENCES) as ZenCadenceId[]).map((id) => {
              const item = ZEN_CADENCES[id];
              const active = cadenceId === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    soundEffects.playClick();
                    onChangeCadence(id);
                  }}
                  className={`h-8 px-2.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    active
                      ? "bg-sky-400 text-[#062238] font-semibold"
                      : "text-slate-200 hover:text-white"
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          {/* Soundscape Controls */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                soundEffects.playClick();
                setSoundEnabled((v) => !v);
              }}
              className={`h-8 px-3 rounded-lg inline-flex items-center gap-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                soundEnabled && !isSoundMuted
                  ? "bg-emerald-500/20 text-emerald-200 border border-emerald-400/30"
                  : "bg-white/10 text-slate-300 hover:bg-white/15"
              }`}
            >
              {soundEnabled && !isSoundMuted ? (
                <>
                  <Pause className="w-3.5 h-3.5" />
                  <span>Ambient On</span>
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5" />
                  <span>Play Ambient</span>
                </>
              )}
            </button>

            <div
              role="group"
              aria-label="Soundscape preset"
              className="inline-flex items-center p-0.5 rounded-xl bg-white/8 border border-white/10"
            >
              {SOUND_PRESETS.map((preset) => {
                const active = soundPreset === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => {
                      soundEffects.playClick();
                      setSoundPreset(preset.id);
                      if (!soundEnabled) setSoundEnabled(true);
                    }}
                    className={`h-7 px-2 rounded-lg text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      active
                        ? "bg-white text-[#082036] font-semibold"
                        : "text-slate-300 hover:text-white"
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>

            <div className="inline-flex items-center gap-1.5 pl-1">
              {isSoundMuted || !soundEnabled ? (
                <VolumeX className="w-3.5 h-3.5 text-slate-400" />
              ) : (
                <Volume2 className="w-3.5 h-3.5 text-sky-300" />
              )}
              <input
                type="range"
                aria-label="Ambient volume"
                min={0.05}
                max={1}
                step={0.05}
                value={volume}
                onChange={(e) => setVolume(Number(e.target.value))}
                className="w-16 sm:w-20 accent-sky-400 cursor-pointer"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
