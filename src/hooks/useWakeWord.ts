import { useCallback, useEffect, useRef, useState } from "react";
import type { CompanionMode } from "../types";
import { selectSpeechVoiceConfig } from "../utils/voiceSelection";

const WAKE_STORAGE_KEY = "angels-tec-wake-word-enabled-v1";
const WAKE_WORD_REGEX = /\b(?:hey|hay)\s*,?\s*(?:angel|angels|angle)\b/i;

interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence: number;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionResultListLike {
  length: number;
  [index: number]: SpeechRecognitionResultLike;
}

interface SpeechRecognitionEventLike extends Event {
  resultIndex: number;
  results: SpeechRecognitionResultListLike;
}

interface SpeechRecognitionErrorEventLike extends Event {
  error: string;
}

interface SpeechRecognitionInstanceLike extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  onstart: ((this: SpeechRecognitionInstanceLike, ev: Event) => unknown) | null;
  onresult:
    | ((
        this: SpeechRecognitionInstanceLike,
        ev: SpeechRecognitionEventLike
      ) => unknown)
    | null;
  onerror:
    | ((
        this: SpeechRecognitionInstanceLike,
        ev: SpeechRecognitionErrorEventLike
      ) => unknown)
    | null;
  onend: ((this: SpeechRecognitionInstanceLike, ev: Event) => unknown) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionInstanceLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

function loadInitialWakeEnabled(): boolean {
  try {
    const saved = localStorage.getItem(WAKE_STORAGE_KEY);
    if (saved !== null) return saved === "true";
  } catch {
    // Ignore storage errors
  }
  return true;
}

export type WakeWordStatus =
  | "unsupported"
  | "disabled"
  | "waiting-gesture"
  | "paused-background"
  | "paused-voice"
  | "listening"
  | "speaking-greeting"
  | "permission-denied";

interface UseWakeWordOptions {
  companionMode: CompanionMode;
  isIntroActive: boolean;
  isDirectTalkActive: boolean;
  onWakeTriggered: () => void;
  onGreetingComplete?: () => void;
}

export function useWakeWord({
  companionMode,
  isIntroActive,
  isDirectTalkActive,
  onWakeTriggered,
  onGreetingComplete,
}: UseWakeWordOptions) {
  const isSupported = Boolean(getSpeechRecognitionCtor());
  const [enabled, setEnabled] = useState<boolean>(() =>
    isSupported ? loadInitialWakeEnabled() : false
  );
  const [hasUserGesture, setHasUserGesture] = useState<boolean>(false);
  const [isVisible, setIsVisible] = useState<boolean>(() =>
    typeof document !== "undefined"
      ? document.visibilityState === "visible"
      : true
  );
  const [isWindowFocused, setIsWindowFocused] = useState<boolean>(() =>
    typeof document !== "undefined" ? document.hasFocus() : true
  );
  const [isActivelyListening, setIsActivelyListening] = useState(false);
  const [isSpeakingGreeting, setIsSpeakingGreeting] = useState(false);
  const [permissionDenied, setPermissionDenied] = useState(false);

  const companionModeRef = useRef(companionMode);
  companionModeRef.current = companionMode;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const isDirectTalkActiveRef = useRef(isDirectTalkActive);
  isDirectTalkActiveRef.current = isDirectTalkActive;
  const onWakeTriggeredRef = useRef(onWakeTriggered);
  onWakeTriggeredRef.current = onWakeTriggered;
  const onGreetingCompleteRef = useRef(onGreetingComplete);
  onGreetingCompleteRef.current = onGreetingComplete;

  const recognitionRef = useRef<SpeechRecognitionInstanceLike | null>(null);
  const restartTimerRef = useRef<number | null>(null);
  const speakTimeoutRef = useRef<number | null>(null);
  const isSpeakingRef = useRef(false);
  const lastTriggeredAtRef = useRef(0);
  const consecutiveErrorsRef = useRef(0);
  const shouldListenRef = useRef(false);

  const isAppInUse =
    isVisible && isWindowFocused && !isIntroActive && !isDirectTalkActive;

  const shouldListen =
    isSupported &&
    enabled &&
    !permissionDenied &&
    hasUserGesture &&
    isAppInUse &&
    !isSpeakingGreeting;

  shouldListenRef.current = shouldListen;

  useEffect(() => {
    try {
      localStorage.setItem(WAKE_STORAGE_KEY, String(enabled));
    } catch {
      // Ignore storage errors
    }
  }, [enabled]);

  // Unlock automatically if mic permission was already granted earlier
  useEffect(() => {
    if (!isSupported || hasUserGesture) return;
    if (
      typeof navigator !== "undefined" &&
      navigator.permissions &&
      typeof navigator.permissions.query === "function"
    ) {
      navigator.permissions
        .query({ name: "microphone" as PermissionName })
        .then((res) => {
          if (res.state === "granted") {
            setHasUserGesture(true);
          } else if (res.state === "denied") {
            setPermissionDenied(true);
          }
        })
        .catch(() => {
          // Ignore if permissions API is unsupported for microphone
        });
    }
  }, [hasUserGesture, isSupported]);

  // Track active app usage strictly: visibility, window focus, pagehide, and user interaction
  useEffect(() => {
    const handleVisibility = () => {
      const visible = document.visibilityState === "visible";
      setIsVisible(visible);
      if (visible) {
        setIsWindowFocused(document.hasFocus());
      }
    };

    const handleFocus = () => {
      setIsWindowFocused(true);
      setIsVisible(document.visibilityState === "visible");
    };

    const handleBlur = () => {
      setIsWindowFocused(false);
    };

    const handlePageHide = () => {
      setIsVisible(false);
      setIsWindowFocused(false);
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort();
        } catch {
          // Ignore
        }
      }
    };

    const handleFirstInteraction = () => {
      setHasUserGesture(true);
      setIsWindowFocused(true);
      setIsVisible(document.visibilityState === "visible");
      window.removeEventListener("pointerdown", handleFirstInteraction);
      window.removeEventListener("keydown", handleFirstInteraction);
    };

    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("focus", handleFocus);
    window.addEventListener("blur", handleBlur);
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("beforeunload", handlePageHide);
    window.addEventListener("pointerdown", handleFirstInteraction, {
      passive: true,
      once: true,
    });
    window.addEventListener("keydown", handleFirstInteraction, {
      passive: true,
      once: true,
    });

    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("blur", handleBlur);
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("beforeunload", handlePageHide);
      window.removeEventListener("pointerdown", handleFirstInteraction);
      window.removeEventListener("keydown", handleFirstInteraction);
    };
  }, []);

  const stopRecognition = useCallback(() => {
    if (restartTimerRef.current) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
    const rec = recognitionRef.current;
    if (rec) {
      recognitionRef.current = null;
      try {
        rec.onstart = null;
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        rec.abort();
      } catch {
        // Ignore abort errors
      }
    }
    setIsActivelyListening(false);
  }, []);

  const speakWakeGreeting = useCallback(() => {
    isSpeakingRef.current = true;
    setIsSpeakingGreeting(true);
    stopRecognition();

    const finishSpeaking = (triggerTalkMode: boolean) => {
      if (!isSpeakingRef.current) return;
      if (speakTimeoutRef.current) {
        window.clearTimeout(speakTimeoutRef.current);
        speakTimeoutRef.current = null;
      }
      isSpeakingRef.current = false;
      setIsSpeakingGreeting(false);
      if (
        triggerTalkMode &&
        enabledRef.current &&
        !isDirectTalkActiveRef.current
      ) {
        onGreetingCompleteRef.current?.();
      }
    };

    if (typeof window === "undefined") {
      finishSpeaking(true);
      return;
    }

    if (!("speechSynthesis" in window)) {
      speakTimeoutRef.current = globalThis.setTimeout(
        () => finishSpeaking(true),
        1500
      ) as unknown as number;
      return;
    }

    try {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(
        "Hello, how can I help you today?"
      );
      const { voice, pitch, rate } = selectSpeechVoiceConfig(
        companionModeRef.current
      );
      if (voice) utterance.voice = voice;
      utterance.pitch = pitch;
      utterance.rate = rate;
      utterance.onend = () => finishSpeaking(true);
      utterance.onerror = () => finishSpeaking(true);
      // Safety fallback in case a browser speech engine never fires onend
      speakTimeoutRef.current = window.setTimeout(
        () => finishSpeaking(true),
        3500
      );
      window.speechSynthesis.speak(utterance);
    } catch {
      finishSpeaking(true);
    }
  }, [stopRecognition]);

  const startRecognition = useCallback(() => {
    if (!shouldListenRef.current || recognitionRef.current || isSpeakingRef.current) {
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) return;

    try {
      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = "en-US";
      rec.maxAlternatives = 2;

      rec.onstart = () => {
        consecutiveErrorsRef.current = 0;
        setIsActivelyListening(true);
      };

      rec.onresult = (event) => {
        if (isSpeakingRef.current || !shouldListenRef.current) return;
        const now = Date.now();
        if (now - lastTriggeredAtRef.current < 4500) return;

        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          for (let alt = 0; alt < result.length; alt++) {
            const transcript = result[alt]?.transcript ?? "";
            if (WAKE_WORD_REGEX.test(transcript)) {
              lastTriggeredAtRef.current = now;
              onWakeTriggeredRef.current();
              speakWakeGreeting();
              return;
            }
          }
        }
      };

      rec.onerror = (event) => {
        const err = event.error;
        if (err === "not-allowed" || err === "service-not-allowed") {
          setPermissionDenied(true);
          setEnabled(false);
          stopRecognition();
          return;
        }
        if (err === "aborted") return;
        consecutiveErrorsRef.current += 1;
      };

      rec.onend = () => {
        if (recognitionRef.current === rec) {
          recognitionRef.current = null;
        }
        setIsActivelyListening(false);
        if (!shouldListenRef.current || isSpeakingRef.current) return;

        const delayMs = Math.min(
          5000,
          350 * Math.pow(2, Math.min(4, consecutiveErrorsRef.current))
        );
        if (restartTimerRef.current) {
          window.clearTimeout(restartTimerRef.current);
        }
        restartTimerRef.current = window.setTimeout(() => {
          restartTimerRef.current = null;
          startRecognition();
        }, delayMs);
      };

      recognitionRef.current = rec;
      rec.start();
    } catch {
      recognitionRef.current = null;
      setIsActivelyListening(false);
    }
  }, [speakWakeGreeting, stopRecognition]);

  useEffect(() => {
    if (shouldListen) {
      startRecognition();
    } else {
      stopRecognition();
    }
  }, [shouldListen, startRecognition, stopRecognition]);

  useEffect(() => {
    if (isSpeakingRef.current && (isDirectTalkActive || !enabled)) {
      if (speakTimeoutRef.current) {
        window.clearTimeout(speakTimeoutRef.current);
        speakTimeoutRef.current = null;
      }
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // Ignore
        }
      }
      isSpeakingRef.current = false;
      setIsSpeakingGreeting(false);
    }
  }, [enabled, isDirectTalkActive]);

  useEffect(() => {
    return () => {
      isSpeakingRef.current = false;
      stopRecognition();
      if (speakTimeoutRef.current) {
        window.clearTimeout(speakTimeoutRef.current);
      }
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // Ignore
        }
      }
    };
  }, [stopRecognition]);

  const toggleEnabled = useCallback(() => {
    if (!isSupported) return;
    setHasUserGesture(true);
    setPermissionDenied(false);
    setEnabled((prev) => !prev);
  }, [isSupported]);

  let status: WakeWordStatus = "disabled";
  if (!isSupported) {
    status = "unsupported";
  } else if (permissionDenied) {
    status = "permission-denied";
  } else if (!enabled) {
    status = "disabled";
  } else if (isSpeakingGreeting) {
    status = "speaking-greeting";
  } else if (isDirectTalkActive) {
    status = "paused-voice";
  } else if (!isVisible || !isWindowFocused || isIntroActive) {
    status = "paused-background";
  } else if (!hasUserGesture) {
    status = "waiting-gesture";
  } else if (isActivelyListening) {
    status = "listening";
  } else {
    status = "waiting-gesture";
  }

  return {
    isSupported,
    enabled,
    status,
    isListening: status === "listening",
    isSpeakingGreeting,
    toggleEnabled,
  };
}
