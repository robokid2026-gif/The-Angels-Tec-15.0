import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatModelId, CompanionMode, VoiceStatus } from "../types";
import { selectSpeechVoiceConfig } from "../utils/voiceSelection";

interface UseLiveVoiceOptions {
  companionMode?: CompanionMode;
  selectedModel?: ChatModelId;
  threadId?: string;
  onUserTranscript?: (text: string) => void;
  onAssistantTranscript?: (text: string) => void;
  onSpeakingChange?: (speaking: boolean) => void;
}

interface SpeechRecognitionAlternativeLike {
  transcript?: string;
}

interface SpeechRecognitionResultLike {
  isFinal?: boolean;
  0?: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex?: number;
  results?: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
}

interface BrowserSpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => BrowserSpeechRecognition;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

function stripMarkdownForSpeech(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_`#>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function useLiveVoice({
  companionMode = "angels",
  selectedModel = "free-ai",
  threadId,
  onUserTranscript,
  onAssistantTranscript,
  onSpeakingChange,
}: UseLiveVoiceOptions) {
  const [status, setStatus] = useState<VoiceStatus>("disconnected");
  const [error, setError] = useState<string | null>(null);
  const [audioLevel, setAudioLevel] = useState(0);
  const [liveInputPreview, setLiveInputPreview] = useState("");
  const [liveOutputPreview, setLiveOutputPreview] = useState("");

  const statusRef = useRef<VoiceStatus>("disconnected");
  statusRef.current = status;
  const companionModeRef = useRef<CompanionMode>(companionMode);
  companionModeRef.current = companionMode;
  const selectedModelRef = useRef<ChatModelId>(selectedModel);
  selectedModelRef.current = selectedModel;
  const threadIdRef = useRef<string | undefined>(threadId);
  threadIdRef.current = threadId;

  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRafRef = useRef<number | null>(null);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const isDisconnectedRef = useRef(true);
  const isSpeakingRef = useRef(false);
  const processingRef = useRef(false);
  const speakAnimRafRef = useRef<number | null>(null);
  const turnHistoryRef = useRef<
    Array<{ role: "user" | "assistant"; content: string }>
  >([]);

  const callbacksRef = useRef({
    onUserTranscript,
    onAssistantTranscript,
    onSpeakingChange,
  });
  callbacksRef.current = {
    onUserTranscript,
    onAssistantTranscript,
    onSpeakingChange,
  };

  const stopOutputPlayback = useCallback(() => {
    if (speakAnimRafRef.current) {
      window.cancelAnimationFrame(speakAnimRafRef.current);
      speakAnimRafRef.current = null;
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore
      }
    }
    if (isSpeakingRef.current) {
      isSpeakingRef.current = false;
      callbacksRef.current.onSpeakingChange?.(false);
    }
    setLiveOutputPreview("");
  }, []);

  const cleanupResources = useCallback(() => {
    isDisconnectedRef.current = true;
    processingRef.current = false;
    stopOutputPlayback();

    if (analyserRafRef.current) {
      window.cancelAnimationFrame(analyserRafRef.current);
      analyserRafRef.current = null;
    }

    if (recognitionRef.current) {
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.abort();
      } catch {
        // Ignore
      }
    }

    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }

    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }

    setAudioLevel(0);
    setLiveInputPreview("");
    setLiveOutputPreview("");
  }, [stopOutputPlayback]);

  const disconnect = useCallback(() => {
    cleanupResources();
    setStatus("disconnected");
  }, [cleanupResources]);

  const speakReply = useCallback(async (replyText: string) => {
    if (isDisconnectedRef.current) return;
    const cleanSpeech = stripMarkdownForSpeech(replyText);

    const finishPlayback = () => {
      if (speakAnimRafRef.current) {
        window.cancelAnimationFrame(speakAnimRafRef.current);
        speakAnimRafRef.current = null;
      }
      isSpeakingRef.current = false;
      callbacksRef.current.onSpeakingChange?.(false);
      setAudioLevel(0);
      setLiveOutputPreview("");
      if (!isDisconnectedRef.current) {
        setStatus("listening");
      }
    };

    if (!cleanSpeech || typeof window === "undefined" || !("speechSynthesis" in window)) {
      finishPlayback();
      return;
    }

    isSpeakingRef.current = true;
    callbacksRef.current.onSpeakingChange?.(true);
    setStatus("speaking");
    setLiveOutputPreview(replyText);

    const pulseSpeechLevel = () => {
      if (!isSpeakingRef.current || isDisconnectedRef.current) return;
      const t = performance.now() / 120;
      setAudioLevel(0.28 + Math.abs(Math.sin(t)) * 0.42);
      speakAnimRafRef.current = window.requestAnimationFrame(pulseSpeechLevel);
    };
    speakAnimRafRef.current = window.requestAnimationFrame(pulseSpeechLevel);

    await new Promise<void>((resolve) => {
      try {
        window.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance(cleanSpeech.slice(0, 420));
        const { voice, pitch, rate } = selectSpeechVoiceConfig(
          companionModeRef.current
        );
        if (voice) utter.voice = voice;
        utter.rate = rate;
        utter.pitch = pitch;
        utter.onend = () => resolve();
        utter.onerror = () => resolve();
        window.speechSynthesis.speak(utter);
      } catch {
        resolve();
      }
    });

    finishPlayback();
  }, []);

  const submitSpokenQuery = useCallback(
    async (spokenText: string) => {
      const clean = spokenText.trim();
      if (!clean || isDisconnectedRef.current || processingRef.current) return;
      processingRef.current = true;

      try {
        callbacksRef.current.onUserTranscript?.(clean);
        setLiveInputPreview("");

        const nextHistory = [
          ...turnHistoryRef.current.slice(-6),
          { role: "user" as const, content: clean },
        ];

        const res = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            messages: nextHistory,
            companionMode: companionModeRef.current,
            model: selectedModelRef.current,
            groundingMode: "search",
            threadId: threadIdRef.current,
          }),
        });

        const payload = (await res.json().catch(() => ({}))) as {
          reply?: string;
          error?: string;
        };

        if (!res.ok) {
          throw new Error(payload.error || "Free.ai voice request failed.");
        }
        if (isDisconnectedRef.current) return;

        const replyText =
          payload.reply?.trim() || "Here is my response from Free.ai.";

        turnHistoryRef.current = [
          ...nextHistory,
          { role: "assistant", content: replyText },
        ];

        callbacksRef.current.onAssistantTranscript?.(replyText);
        await speakReply(replyText);
      } catch (err) {
        if (!isDisconnectedRef.current) {
          setError(
            err instanceof Error
              ? err.message
              : "Could not reach Free.ai."
          );
          setStatus("error");
          cleanupResources();
        }
      } finally {
        processingRef.current = false;
      }
    },
    [cleanupResources, speakReply]
  );

  const connect = useCallback(async () => {
    const curr = statusRef.current;
    if (curr === "connecting" || curr === "listening" || curr === "speaking") {
      return;
    }

    const RecognitionCtor = getSpeechRecognitionCtor();
    if (!RecognitionCtor) {
      setError(
        "Live browser speech recognition is not supported in this browser. Use Chrome or Edge, or type your question in chat."
      );
      setStatus("error");
      return;
    }

    isDisconnectedRef.current = false;
    turnHistoryRef.current = [];
    setError(null);
    setStatus("connecting");
    setLiveInputPreview("");
    setLiveOutputPreview("");

    try {
      if (navigator.mediaDevices?.getUserMedia) {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        if (isDisconnectedRef.current) {
          for (const t of stream.getTracks()) t.stop();
          return;
        }
        streamRef.current = stream;

        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext })
            .webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx();
          audioCtxRef.current = ctx;
          const src = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 256;
          src.connect(analyser);
          const dataArray = new Uint8Array(analyser.frequencyBinCount);

          const meterLoop = () => {
            if (isDisconnectedRef.current) return;
            if (!isSpeakingRef.current) {
              analyser.getByteTimeDomainData(dataArray);
              let sum = 0;
              for (let i = 0; i < dataArray.length; i++) {
                const v = (dataArray[i] - 128) / 128;
                sum += v * v;
              }
              const rms = Math.sqrt(sum / dataArray.length);
              setAudioLevel(Math.min(1, rms * 5.5));
            }
            analyserRafRef.current = window.requestAnimationFrame(meterLoop);
          };
          analyserRafRef.current = window.requestAnimationFrame(meterLoop);
        }
      }

      const recognition = new RecognitionCtor();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang = "en-US";
      recognitionRef.current = recognition;

      recognition.onresult = (event) => {
        if (isDisconnectedRef.current || isSpeakingRef.current || processingRef.current) {
          return;
        }
        const results = event.results;
        if (!results) return;
        let interim = "";
        let finalText = "";
        const startIdx = event.resultIndex ?? 0;
        for (let i = startIdx; i < results.length; i++) {
          const res = results[i];
          const txt = res?.[0]?.transcript ?? "";
          if (res?.isFinal) {
            finalText += ` ${txt}`;
          } else {
            interim += ` ${txt}`;
          }
        }
        const cleanInterim = interim.trim();
        if (cleanInterim) {
          setLiveInputPreview(cleanInterim);
        }
        const cleanFinal = finalText.trim();
        if (cleanFinal) {
          void submitSpokenQuery(cleanFinal);
        }
      };

      recognition.onerror = (evt) => {
        if (isDisconnectedRef.current) return;
        const code = evt.error || "";
        if (code === "no-speech" || code === "aborted") return;
        if (code === "not-allowed" || code === "service-not-allowed") {
          setError("Microphone permission was denied for voice search.");
          setStatus("error");
          cleanupResources();
        }
      };

      recognition.onend = () => {
        if (isDisconnectedRef.current || !recognitionRef.current) return;
        try {
          recognitionRef.current.start();
        } catch {
          // Ignore restart race
        }
      };

      recognition.start();
      setStatus("listening");
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Unable to access microphone for voice search."
      );
      cleanupResources();
      setStatus("error");
    }
  }, [cleanupResources, submitSpokenQuery]);

  useEffect(() => {
    return () => {
      cleanupResources();
    };
  }, [cleanupResources]);

  return {
    status,
    error,
    audioLevel,
    liveInputPreview,
    liveOutputPreview,
    connect,
    disconnect,
    clearError: () => {
      setError(null);
      if (statusRef.current === "error") setStatus("disconnected");
    },
  };
}
