"use client";

import { useState, useEffect, useCallback, useMemo } from "react";
import { useRouter } from "next/navigation";
import { motion } from "motion/react";
import { Play, Pause, SkipBack, Sparkles } from "lucide-react";
import { StemUpload } from "@/components/mixer/StemUpload";
import { StemList } from "@/components/mixer/StemList";
import { StemTimeline } from "@/components/mixer/StemTimeline";
import { MixToolbar } from "@/components/mixer/MixToolbar";
import { ExportPanel, type ExportSettings } from "@/components/export/ExportPanel";
import { SeparationProgressCard } from "@/components/mix/SeparationProgressCard";
import { useMixEngine } from "@/hooks/useMixEngine";
import { useMixerStore } from "@/lib/stores/mixer-store";
import { formatAutoMixStageLabel } from "@/lib/mix/auto-mix-label";
import { useTurnstileToken } from "@/components/security/TurnstileGate";
import { type ShellScreen } from "@/components/shell/Sidebar";
import { AppShell } from "@/components/shell/AppShell";
import { libraryEntriesToSidebarTracks } from "@/components/shell/sidebar-tracks";
import { useSettingsStore } from "@/lib/stores/settings-store";
import { useLibraryStore } from "@/lib/stores/library-store";
import { openLibraryEntryFromList } from "@/lib/storage/library-resume";
import {
  startSeparation,
  downloadStem,
  checkBackendHealth,
  SeparationError,
  type SeparationErrorDetails,
} from "@/lib/api/separation";
import { pollSeparationUntilDone } from "@/lib/api/separation-polling";
import {
  computeSeparationStageView,
  deriveSeparationStage,
  emitSeparationDownloading,
  emitSeparationUploadStart,
  makeSeparationStageEmitter,
  type SeparationStage,
} from "@/lib/api/separation-stage";
import { emitStage, emitErrorTrace, newRunId } from "@/lib/analysis-stage/emitter";
import { useAnalysisStageStore } from "@/lib/stores/analysis-stage-store";
import type { JobStatus } from "@/lib/api/separation";
import type { StemChannelParams } from "@/types/mixer";
import type { RepairCoherence } from "@/lib/audio/smart-repair";

function formatTime(s: number): string {
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2, "0")}`;
}

export function StemsView() {
  const router = useRouter();
  const proMode = useSettingsStore((s) => s.proMode);
  const setProMode = useSettingsStore((s) => s.setProMode);
  const libraryEntries = useLibraryStore((s) => s.entries);
  const activeFingerprint = useLibraryStore((s) => s.activeFingerprint);
  const hydrateLibrary = useLibraryStore((s) => s.hydrate);
  const libraryHydrated = useLibraryStore((s) => s.hydrated);
  const stems = useMixerStore((s) => s.stems);
  const isAutoMixing = useMixerStore((s) => s.isAutoMixing);
  const autoMixRunId = useMixerStore((s) => s.autoMixRunId);
  const masterParams = useMixerStore((s) => s.masterParams);
  const autoMixRun = useAnalysisStageStore((s) =>
    autoMixRunId ? s.runs[autoMixRunId] : undefined
  );
  const autoMixActiveStage = autoMixRun?.activeStage ?? null;
  const autoMixLabel = isAutoMixing
    ? formatAutoMixStageLabel(autoMixActiveStage)
    : "Auto Mix";

  const {
    isPlaying,
    currentTime,
    duration,
    play,
    pause,
    stop,
    seek,
    loadStems,
    updateStemParam,
    toggleMute,
    toggleSolo,
    autoMix,
    setStemOffset,
    engine,
  } = useMixEngine();

  const [isLoadingStems, setIsLoadingStems] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isRendering, setIsRendering] = useState(false);
  const [showExportDialog, setShowExportDialog] = useState(false);

  // Separation state
  const [isSeparating, setIsSeparating] = useState(false);
  const [separationStatus, setSeparationStatus] = useState<JobStatus | null>(null);
  const [separationError, setSeparationError] =
    useState<SeparationErrorDetails | null>(null);
  const [separationRunId, setSeparationRunId] = useState<string | null>(null);
  const [separationStartedAt, setSeparationStartedAt] = useState<number | null>(
    null
  );
  const [separationNow, setSeparationNow] = useState(() => Date.now());
  const [showModelSelect, setShowModelSelect] = useState(false);
  const [pendingSingleFile, setPendingSingleFile] = useState<File | null>(null);
  const [smartRepairEnabled, setSmartRepairEnabled] = useState(true);
  const [phaseCoherence, setPhaseCoherence] = useState<RepairCoherence | null>(
    null
  );
  // Ids of stems that carry meaningful stereo (side) energy — the "Split L/R"
  // control is gated on this. Analysis is O(samples) so it runs off-render.
  const [pannedStemIds, setPannedStemIds] = useState<Set<string>>(
    () => new Set()
  );
  const { tokenRef, gate: turnstileGate } = useTurnstileToken();
  const [backendAvailable, setBackendAvailable] = useState<boolean | null>(null);

  // Tick separationNow once per second while a run is active so the elapsed
  // timer in SeparationProgressCard updates live (mirrors DeepMastering).
  useEffect(() => {
    if (!isSeparating) return;
    const id = setInterval(() => setSeparationNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [isSeparating]);

  // Hydrate the library so the shared sidebar can list real tracks on /mix.
  useEffect(() => {
    if (!libraryHydrated) void hydrateLibrary();
  }, [libraryHydrated, hydrateLibrary]);

  // Detect which loaded stems have panned (stereo) content so we can offer the
  // client-side "Split L/R" control. Recomputes only when the stem set changes.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { analyzePanContent } = await import("@/lib/audio/stereo-split");
      const ids = new Set<string>();
      for (const s of stems) {
        if (
          s.audioBuffer &&
          s.audioBuffer.numberOfChannels > 1 &&
          analyzePanContent(s.audioBuffer).hasPannedContent
        ) {
          ids.add(s.id);
        }
      }
      if (!cancelled) setPannedStemIds(ids);
    })();
    return () => {
      cancelled = true;
    };
  }, [stems]);

  // Subscribe to the harness store for the current separation run so the card
  // can show per-stage durations + failed-at label.
  const separationRun = useAnalysisStageStore((s) =>
    separationRunId ? s.runs[separationRunId] : undefined
  );
  const separationView = computeSeparationStageView(
    separationRun,
    separationNow
  );
  const separationActiveStage: SeparationStage | null = separationStatus
    ? deriveSeparationStage(separationStatus)
    : null;
  const separationElapsedSec =
    isSeparating && separationStartedAt
      ? Math.max(
          0,
          Math.floor((separationNow - separationStartedAt) / 1000)
        )
      : 0;
  const separationCardStatus: "idle" | "analyzing" | "error" = separationError
    ? "error"
    : isSeparating
      ? "analyzing"
      : "idle";

  // Check backend on mount
  useEffect(() => {
    // The probe can outlive the view (navigating away, or a test unmounting
    // before the request settles): never set state on an unmounted component.
    let active = true;
    checkBackendHealth().then((h) => {
      if (active) setBackendAvailable(h.ok);
    });
    return () => {
      active = false;
    };
  }, []);

  // Pick up files passed from home page via sessionStorage
  useEffect(() => {
    const urlsJson = sessionStorage.getItem("pendingMixUrls");
    const namesJson = sessionStorage.getItem("pendingMixFiles");
    if (!urlsJson || !namesJson) return;

    sessionStorage.removeItem("pendingMixUrls");
    sessionStorage.removeItem("pendingMixFiles");

    const urls: string[] = JSON.parse(urlsJson);
    const names: string[] = JSON.parse(namesJson);

    (async () => {
      try {
        const files = await Promise.all(
          urls.map(async (url, i) => {
            const res = await fetch(url);
            const blob = await res.blob();
            URL.revokeObjectURL(url);
            return new File([blob], names[i], { type: blob.type });
          })
        );
        await handleStemsLoaded(files);
      } catch (e) {
        setLoadError(e instanceof Error ? e.message : "Failed to load files");
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleStartSeparation = useCallback(
    async (file: File, model: string) => {
      setShowModelSelect(false);
      setPendingSingleFile(null);
      setIsSeparating(true);
      setLoadError(null);
      setSeparationError(null);
      setPhaseCoherence(null);
      setSeparationStatus({
        jobId: "",
        status: "queued",
        progress: 0,
        model,
        stems: [],
        error: null,
      });

      const runId = newRunId();
      setSeparationRunId(runId);
      setSeparationStartedAt(Date.now());
      setSeparationNow(Date.now());
      emitSeparationUploadStart(runId);
      const ctl = new AbortController();

      let jobId = "";
      try {
        const startResult = await startSeparation(
          file,
          model,
          tokenRef.current,
          ctl.signal
        );
        jobId = startResult.jobId;

        const stageEmitter = makeSeparationStageEmitter(runId);
        const pollResult = await pollSeparationUntilDone(
          {
            jobId,
            signal: ctl.signal,
            isCancelling: () => false,
            onPoll: (status, elapsedMs) => {
              setSeparationStatus(status);
              stageEmitter(status, elapsedMs);
            },
          }
        );

        if (pollResult.kind === "cancelled") {
          setIsSeparating(false);
          return;
        }

        const finalStatus = pollResult.final;

        // Download all stems and load into mixer
        emitSeparationDownloading(runId);
        await engine.init();
        const ctx = engine.ctx!;
        const stemBuffers: Array<{ name: string; buffer: AudioBuffer }> = [];

        for (const stem of finalStatus.stems) {
          if (!stem.ready) continue;
          const arrayBuf = await downloadStem(jobId, stem.name);
          const audioBuf = await ctx.decodeAudioData(arrayBuf);
          stemBuffers.push({ name: `${stem.name}.wav`, buffer: audioBuf });
        }

        // Apply Smart Repair if enabled
        if (smartRepairEnabled) {
          const { applySmartRepair, summarizeRepairCoherence } = await import(
            "@/lib/audio/smart-repair"
          );
          // Decode original for phase coherence
          const origBuf = await file.arrayBuffer();
          const originalMix = await ctx.decodeAudioData(origBuf);
          const mixSamples = originalMix.getChannelData(0);

          for (const stem of stemBuffers) {
            const stemType = stem.name.replace(".wav", "") as import("@/types/mixer").StemClassification;
            for (let c = 0; c < stem.buffer.numberOfChannels; c++) {
              const samples = stem.buffer.getChannelData(c);
              const repaired = applySmartRepair(samples, {
                stemType,
                sampleRate: stem.buffer.sampleRate,
                mixSamples,
              });
              stem.buffer.getChannelData(c).set(repaired);
            }
          }

          // Verify the repaired stems still sum back to the original mix and
          // surface the coherence so a bad separation/repair is visible.
          setPhaseCoherence(
            summarizeRepairCoherence(
              stemBuffers.map((s) => s.buffer.getChannelData(0)),
              mixSamples,
              originalMix.sampleRate
            )
          );
        }

        // Load directly using the engine's loadStems-like flow
        const { generateWaveformPeaks } = await import("@/lib/audio/stem-loader");
        const { DEFAULT_CHANNEL_PARAMS, STEM_COLORS } = await import("@/types/mixer");
        const stemTracks = stemBuffers.map((s, i) => ({
          id: `stem-${Date.now()}-${i}`,
          name: s.name,
          audioBuffer: s.buffer,
          waveformPeaks: generateWaveformPeaks(s.buffer),
          classification: s.name.replace(".wav", "") as import("@/types/mixer").StemClassification,
          confidence: 0.9,
          channelParams: { ...DEFAULT_CHANNEL_PARAMS },
          offset: 0,
          duration: s.buffer.duration,
          color: STEM_COLORS[i % STEM_COLORS.length],
        }));

        useMixerStore.getState().addStems(stemTracks);
        for (const t of stemTracks) {
          engine.addStem(t);
        }

        // Auto-mix after separation
        await autoMix();

        // Mark the harness run as done now that downloads + auto-mix complete.
        emitStage({
          flow: "smart-split",
          runId,
          stage: "done",
          phase: "end",
          progress: 100,
        });
        setIsSeparating(false);
      } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") {
          setIsSeparating(false);
          return;
        }
        const details: SeparationErrorDetails =
          e instanceof SeparationError
            ? e.details
            : {
                message: e instanceof Error ? e.message : "Separation failed",
                status: "client",
                jobId: jobId || undefined,
                raw: e instanceof Error ? (e.stack ?? e.message) : String(e),
                at: new Date().toISOString(),
              };
        emitStage({
          flow: "smart-split",
          runId,
          stage: "error",
          phase: "error",
          note: details.message,
        });
        emitErrorTrace(runId, details.message);
        setSeparationError(details);
        setLoadError(details.message);
        setIsSeparating(false);
      }
    },
    [engine, autoMix, smartRepairEnabled, tokenRef]
  );

  const handleStemsLoaded = async (files: File[]) => {
    // Single audio file → trigger separation if backend available
    if (files.length === 1 && !files[0].name.endsWith(".zip") && backendAvailable) {
      setPendingSingleFile(files[0]);
      setShowModelSelect(true);
      return;
    }

    // Multi-file or ZIP → load directly into mixer
    setIsLoadingStems(true);
    setLoadError(null);
    try {
      await loadStems(files);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Failed to load stems");
    } finally {
      setIsLoadingStems(false);
    }
  };

  const handleParamChange = (
    stemId: string,
    key: keyof StemChannelParams,
    value: StemChannelParams[keyof StemChannelParams]
  ) => {
    updateStemParam(stemId, key, value);
  };

  const handleAutoMix = async () => {
    setLoadError(null);
    try {
      await autoMix();
    } catch (e) {
      // Standalone Auto-Mix button: surface mid-loop stem failures in the UI
      // instead of leaving an unhandled rejection. autoMix() throws an error
      // already prefixed with the failing stem ("Failed analyzing <name>: …").
      setLoadError(e instanceof Error ? e.message : "Auto-mix failed");
    }
  };

  const handleSplitFurther = useCallback(
    async (stemId: string) => {
      const stem = stems.find((s) => s.id === stemId);
      if (!stem?.audioBuffer || !backendAvailable) return;

      setIsSeparating(true);
      setLoadError(null);
      setSeparationError(null);

      const runId = newRunId();
      setSeparationRunId(runId);
      setSeparationStartedAt(Date.now());
      setSeparationNow(Date.now());
      emitSeparationUploadStart(runId);
      const ctl = new AbortController();

      let jobId = "";
      try {
        // Encode the stem's audio buffer to WAV for upload
        const { encodeWav } = await import("@/lib/audio/wav-encoder");
        const wavData = encodeWav(stem.audioBuffer, 16);
        const blob = new Blob([wavData], { type: "audio/wav" });
        const file = new File([blob], `${stem.name}`, { type: "audio/wav" });

        // Start separation on the "other" stem
        const startResult = await startSeparation(
          file,
          "htdemucs_6s",
          tokenRef.current,
          ctl.signal
        );
        jobId = startResult.jobId;

        const stageEmitter = makeSeparationStageEmitter(runId);
        const pollResult = await pollSeparationUntilDone(
          {
            jobId,
            signal: ctl.signal,
            isCancelling: () => false,
            onPoll: (status, elapsedMs) => {
              setSeparationStatus(status);
              stageEmitter(status, elapsedMs);
            },
          }
        );

        if (pollResult.kind === "cancelled") {
          setIsSeparating(false);
          return;
        }

        const finalStatus = pollResult.final;

        // Download sub-stems
        emitSeparationDownloading(runId);
        await engine.init();
        const ctx = engine.ctx!;
        const { generateWaveformPeaks } = await import("@/lib/audio/stem-loader");
        const { DEFAULT_CHANNEL_PARAMS, STEM_COLORS } = await import("@/types/mixer");

        const newTracks = [];
        for (const s of finalStatus.stems) {
          if (!s.ready) continue;
          const buf = await downloadStem(jobId, s.name);
          const audioBuf = await ctx.decodeAudioData(buf);
          const track = {
            id: `stem-${Date.now()}-sub-${s.name}`,
            name: `Other → ${s.name}.wav`,
            audioBuffer: audioBuf,
            waveformPeaks: generateWaveformPeaks(audioBuf),
            classification: s.name as import("@/types/mixer").StemClassification,
            confidence: 0.6,
            channelParams: { ...DEFAULT_CHANNEL_PARAMS },
            offset: stem.offset,
            duration: audioBuf.duration,
            color: STEM_COLORS[Math.floor(Math.random() * STEM_COLORS.length)],
          };
          newTracks.push(track);
        }

        // Remove original "other" stem and add sub-stems
        useMixerStore.getState().removeStem(stemId);
        engine.removeStem(stemId);
        useMixerStore.getState().addStems(newTracks);
        for (const t of newTracks) engine.addStem(t);

        emitStage({
          flow: "smart-split",
          runId,
          stage: "done",
          phase: "end",
          progress: 100,
        });
        setIsSeparating(false);
      } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") {
          setIsSeparating(false);
          return;
        }
        const details: SeparationErrorDetails =
          e instanceof SeparationError
            ? e.details
            : {
                message:
                  e instanceof Error ? e.message : "Re-separation failed",
                status: "client",
                jobId: jobId || undefined,
                raw: e instanceof Error ? (e.stack ?? e.message) : String(e),
                at: new Date().toISOString(),
              };
        emitStage({
          flow: "smart-split",
          runId,
          stage: "error",
          phase: "error",
          note: details.message,
        });
        emitErrorTrace(runId, details.message);
        setSeparationError(details);
        setLoadError(details.message);
        setIsSeparating(false);
      }
    },
    [stems, backendAvailable, engine, tokenRef]
  );

  // Client-side stereo sub-split: M/S-decode a panned stem into hard-panned
  // L/R sub-stems. No backend needed (distinct from "Split Further" above).
  const handleSplitStereo = useCallback(
    async (stemId: string) => {
      const stem = stems.find((s) => s.id === stemId);
      if (!stem?.audioBuffer) return;

      const { stereoSplit } = await import("@/lib/audio/stereo-split");
      const { buildStereoSubTracks } = await import(
        "@/lib/mix/split-stereo-tracks"
      );
      const { generateWaveformPeaks } = await import("@/lib/audio/stem-loader");

      await engine.init();
      const ctx = engine.ctx!;
      const sr = stem.audioBuffer.sampleRate;
      const split = stereoSplit(stem.audioBuffer);

      const makeBuffer = (data: Float32Array) => {
        const buf = ctx.createBuffer(1, data.length, sr);
        buf.getChannelData(0).set(data);
        return buf;
      };

      const newTracks = buildStereoSubTracks(
        stem,
        split,
        makeBuffer,
        generateWaveformPeaks,
        Date.now()
      );

      useMixerStore.getState().removeStem(stemId);
      engine.removeStem(stemId);
      useMixerStore.getState().addStems(newTracks);
      for (const t of newTracks) engine.addStem(t);
    },
    [stems, engine]
  );

  const handleSendToMaster = async () => {
    if (stems.length === 0 || isRendering) return;
    setIsRendering(true);
    try {
      // Dynamic import to keep initial bundle light
      const { renderMix } = await import("@/lib/audio/mix-renderer");
      const { useAudioStore } = await import("@/lib/stores/audio-store");

      const rendered = await renderMix(stems, 44100);
      const { encodeWav } = await import("@/lib/audio/wav-encoder");
      const wavData = encodeWav(rendered, 16);
      const syntheticFile = new File([new Blob([wavData], { type: "audio/wav" })], "mixed-stems.wav", {
        type: "audio/wav",
      });

      useAudioStore.getState().setFile(syntheticFile);
      useAudioStore.getState().setAudioBuffer(rendered);
      useAudioStore.getState().setParams(masterParams);

      router.push("/master");
    } catch (e) {
      setLoadError(
        e instanceof Error ? e.message : "Failed to render mix"
      );
    } finally {
      setIsRendering(false);
    }
  };

  // Render the mix at the chosen settings and encode/download via the shared
  // export path so /mix honors format/SR/bit-depth/dither (no more hardcoded
  // 16-bit/44.1 kHz WAV). Invoked by the ExportPanel mounted in the dialog.
  const handleMixExport = async (settings: ExportSettings) => {
    if (stems.length === 0 || isRendering) return;
    setIsRendering(true);
    setLoadError(null);
    try {
      const { renderMix } = await import("@/lib/audio/mix-renderer");
      const { encodeAndDownload } = await import("@/lib/audio/export");

      const rendered = await renderMix(stems, settings.sampleRate, masterParams);
      await encodeAndDownload(rendered, {
        format: settings.format,
        bitDepth: settings.bitDepth,
        dither: settings.dither,
        filename: "mixed-stems",
      });
    } catch (e) {
      setLoadError(
        e instanceof Error ? e.message : "Failed to export mix"
      );
    } finally {
      setIsRendering(false);
    }
  };

  const isEffectivelyMuted = (stemId: string): boolean => {
    return engine.isEffectivelyMuted(stemId);
  };

  const hasStemsLoaded = stems.length > 0;

  const sidebarTracks = useMemo(
    () => libraryEntriesToSidebarTracks(libraryEntries),
    [libraryEntries],
  );

  const handleSelectTrack = useCallback(
    async (id: string) => {
      const res = await openLibraryEntryFromList(id);
      if (res.ok) router.push("/master");
    },
    [router],
  );

  const handleSidebarSelect = (next: ShellScreen) => {
    if (next === "stems") return;
    if (next === "album") router.push("/album");
    else if (next === "upload") router.push("/?screen=upload");
    else router.push("/");
  };

  return (
    <>
      {turnstileGate}
      <AppShell
        activeScreen="stems"
        onSelect={handleSidebarSelect}
        tracks={sidebarTracks}
        activeTrackId={activeFingerprint}
        onSelectTrack={(id) => void handleSelectTrack(id)}
        proMode={proMode}
        onProModeChange={setProMode}
        variant="workspace"
      >
      <MixToolbar
        onBack={() => {
          stop();
          useMixerStore.getState().reset();
          router.push("/");
        }}
        hasStemsLoaded={hasStemsLoaded}
        smartRepairEnabled={smartRepairEnabled}
        onSmartRepairToggle={() => setSmartRepairEnabled(!smartRepairEnabled)}
        onAutoMix={handleAutoMix}
        autoMixDisabled={isAutoMixing}
        autoMixLabel={autoMixLabel}
        onSendToMaster={handleSendToMaster}
        sendDisabled={isRendering}
        onExportMix={() => setShowExportDialog(true)}
        exportDisabled={isRendering}
      />

      <div className="flex-1 flex overflow-hidden">
        {/* Left sidebar: Channel Strips */}
        {hasStemsLoaded && (
          <aside className="w-auto max-w-[50%] border-r border-[rgba(255,255,255,0.06)] overflow-y-auto overflow-x-auto bg-[rgba(255,255,255,0.02)] p-3 shrink-0 hidden lg:block">
            <StemList
              stems={stems}
              onParamChange={handleParamChange}
              onMuteToggle={toggleMute}
              onSoloToggle={toggleSolo}
              isEffectivelyMuted={isEffectivelyMuted}
            />
          </aside>
        )}

        {/* Main content */}
        <div className="min-w-0 flex-1 flex flex-col p-5 gap-4 overflow-y-auto">
          {/* Model selection dialog */}
          {showModelSelect && pendingSingleFile && (
            <div className="rounded-xl bg-[rgba(255,255,255,0.03)] border border-[rgba(255,255,255,0.1)] p-6">
              <p className="text-white text-sm mb-1">
                Single file detected: <strong>{pendingSingleFile.name}</strong>
              </p>
              <p className="text-[rgba(255,255,255,0.4)] text-xs mb-4">
                Choose how many stems to separate into:
              </p>
              <div className="flex gap-3">
                <button
                  onClick={() => handleStartSeparation(pendingSingleFile, "htdemucs")}
                  className="flex-1 py-3 rounded-lg bg-[#0a84ff]/20 text-[#0a84ff] hover:bg-[#0a84ff]/30 text-sm transition-colors"
                >
                  4 Stems
                  <span className="block text-[10px] text-[rgba(255,255,255,0.3)] mt-0.5">
                    vocals, drums, bass, other
                  </span>
                </button>
                <button
                  onClick={() => handleStartSeparation(pendingSingleFile, "htdemucs_6s")}
                  className="flex-1 py-3 rounded-lg bg-[#0a84ff]/20 text-[#0a84ff] hover:bg-[#0a84ff]/30 text-sm transition-colors"
                >
                  6 Stems
                  <span className="block text-[10px] text-[rgba(255,255,255,0.3)] mt-0.5">
                    + guitar, piano
                  </span>
                </button>
              </div>
              <button
                onClick={() => {
                  // Skip separation — load as single stem directly
                  setShowModelSelect(false);
                  setPendingSingleFile(null);
                  loadStems([pendingSingleFile]);
                }}
                className="w-full mt-2 py-2 text-[rgba(255,255,255,0.3)] text-xs hover:text-white transition-colors"
              >
                Skip separation — load as single track
              </button>
            </div>
          )}

          {/* Separation progress */}
          {(isSeparating || separationError) && (
            <SeparationProgressCard
              status={separationCardStatus}
              activeStage={separationActiveStage}
              progress={separationStatus?.progress ?? 0}
              elapsedSec={separationElapsedSec}
              errorDetails={separationError}
              stageDurationsMs={separationView.stageDurationsMs}
              failedAtStageLabel={separationView.failedAtStageLabel}
              stageTraceText={separationView.stageTraceText}
            />
          )}

          {/* Phase-coherence readout for the repaired stems */}
          {phaseCoherence != null && (
            <div
              data-testid="phase-coherence"
              className={`rounded-lg border px-4 py-2 text-xs ${
                phaseCoherence.warn
                  ? "border-yellow-500/20 bg-yellow-500/10 text-yellow-400"
                  : "border-emerald-500/20 bg-emerald-500/10 text-emerald-400"
              }`}
            >
              Phase coherence: {phaseCoherence.score}%
              {phaseCoherence.warn &&
                " — repaired stems drifted from the original mix"}
            </div>
          )}

          {/* Backend unavailable warning */}
          {backendAvailable === false && !hasStemsLoaded && (
            <div className="rounded-lg bg-yellow-500/10 border border-yellow-500/20 px-4 py-3 text-yellow-400 text-xs">
              Separation backend not available. Run <code className="bg-[rgba(255,255,255,0.1)] px-1 rounded">docker compose up</code> to enable Smart Split.
              Multi-file and ZIP uploads still work.
            </div>
          )}

          {/* Upload area (always visible to allow adding more stems) */}
          {!isSeparating && !showModelSelect && (
            <StemUpload
              onStemsLoaded={handleStemsLoaded}
              isLoading={isLoadingStems}
              error={loadError}
              stemCount={stems.length}
            />
          )}

          {hasStemsLoaded && (
            <>
              {/* Timeline */}
              <StemTimeline
                stems={stems}
                currentTime={currentTime}
                duration={duration}
                onSeek={seek}
                onOffsetChange={setStemOffset}
              />

              {/* Split Further buttons for "other" stems */}
              {backendAvailable && stems.some((s) => s.classification === "other") && !isSeparating && (
                <div className="flex flex-wrap gap-2">
                  {stems
                    .filter((s) => s.classification === "other")
                    .map((s) => (
                      <button
                        key={s.id}
                        onClick={() => handleSplitFurther(s.id)}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[rgba(255,255,255,0.06)] text-[rgba(255,255,255,0.5)] hover:bg-[rgba(255,255,255,0.1)] hover:text-white text-xs transition-colors"
                      >
                        <Sparkles className="w-3 h-3" />
                        Split Further: {s.name}
                      </button>
                    ))}
                </div>
              )}

              {/* Split L/R — client-side M/S sub-split for panned stems */}
              {stems.some((s) => pannedStemIds.has(s.id)) && (
                <div className="flex flex-wrap gap-2" data-testid="split-lr-group">
                  {stems
                    .filter((s) => pannedStemIds.has(s.id))
                    .map((s) => (
                      <button
                        key={s.id}
                        onClick={() => handleSplitStereo(s.id)}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[rgba(255,255,255,0.06)] text-[rgba(255,255,255,0.5)] hover:bg-[rgba(255,255,255,0.1)] hover:text-white text-xs transition-colors"
                      >
                        <Sparkles className="w-3 h-3" />
                        Split L/R: {s.name}
                      </button>
                    ))}
                </div>
              )}

              {/* Playback controls */}
              <div className="flex items-center justify-center gap-4">
                <button
                  onClick={stop}
                  className="w-10 h-10 rounded-full bg-[rgba(255,255,255,0.06)] flex items-center justify-center hover:bg-[rgba(255,255,255,0.1)] transition-colors"
                  aria-label="Stop and return to beginning"
                >
                  <SkipBack className="w-4 h-4 text-[rgba(255,255,255,0.7)]" />
                </button>
                <motion.button
                  whileHover={{ scale: 1.05 }}
                  whileTap={{ scale: 0.95 }}
                  onClick={() => (isPlaying ? pause() : play())}
                  disabled={!hasStemsLoaded}
                  className="w-12 h-12 rounded-full bg-gradient-to-b from-[#0a84ff] to-[#0066cc] flex items-center justify-center shadow-[0_2px_20px_rgba(10,132,255,0.35)] disabled:opacity-40"
                  aria-label={isPlaying ? "Pause" : "Play"}
                >
                  {isPlaying ? (
                    <Pause className="w-5 h-5 text-white" />
                  ) : (
                    <Play className="w-5 h-5 text-white ml-0.5" />
                  )}
                </motion.button>
                <div className="text-[rgba(255,255,255,0.5)] text-xs tabular-nums min-w-[80px] text-center">
                  {formatTime(currentTime)} / {formatTime(duration)}
                </div>
              </div>

              {/* Mobile channel strips */}
              <div className="lg:hidden">
                <details className="group">
                  <summary className="cursor-pointer text-[#0a84ff] text-sm py-2 list-none flex items-center gap-1">
                    <span>Show Channel Strips</span>
                  </summary>
                  <div className="pt-2 overflow-x-auto">
                    <StemList
                      stems={stems}
                      onParamChange={handleParamChange}
                      onMuteToggle={toggleMute}
                      onSoloToggle={toggleSolo}
                      isEffectivelyMuted={isEffectivelyMuted}
                    />
                  </div>
                </details>
              </div>

              {/* Send-to-mastering CTA */}
              <div
                data-testid="send-to-master-card"
                className="flex items-center gap-4 rounded-2xl border border-[rgba(255,255,255,0.06)] bg-[rgba(255,255,255,0.03)] p-4"
              >
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#0a84ff]/10 text-[#0a84ff]">
                  <Sparkles className="h-4 w-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-semibold text-white">
                    Send these stems to mastering?
                  </div>
                  <div className="text-[11.5px] text-[rgba(255,255,255,0.5)]">
                    Aurialis will analyze each stem separately and run
                    section-aware EQ/Comp on the bus.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleSendToMaster}
                  disabled={isRendering}
                  className="shrink-0 rounded-lg bg-[#0a84ff] px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-[#0066cc] disabled:opacity-40"
                >
                  {isRendering ? "Rendering…" : "Smart Mix → Master"}
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {showExportDialog && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label="Export mix"
          data-testid="mix-export-dialog"
          onClick={() => {
            if (!isRendering) setShowExportDialog(false);
          }}
        >
          <div
            className="w-full max-w-md"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-sm font-medium text-white">Export mix</h2>
              <button
                type="button"
                onClick={() => setShowExportDialog(false)}
                disabled={isRendering}
                className="rounded-md px-2 py-1 text-xs text-[rgba(255,255,255,0.5)] hover:text-white disabled:opacity-40"
              >
                Close
              </button>
            </div>
            <ExportPanel onExport={handleMixExport} isExporting={isRendering} />
          </div>
        </div>
      )}
      </AppShell>
    </>
  );
}
