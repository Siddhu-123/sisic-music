import { displayTrackTitle } from '../services/titleClean.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  clamp,
  createTonearmGeometry,
  vinylSecondsPerTurn,
  wrappedAngleDelta,
  calculateMotorTargetVelocity,
  stepMotorVelocity,
  inertiaVelocity,
} from '../vinylPhysics.js';
import { RecordSurface } from './RecordSurface.jsx';
import { selectUpcomingQueueItems } from '../services/libraryViewModel.js';

const LONG_PRESS_MS = 420;
const RADIANS_TO_DEGREES = 180 / Math.PI;
// A finger resting on the record stops it. Pointer events stop firing when the hand holds still,
// so no movement for this long means "held still" and the scratch velocity drops to zero.
const SCRATCH_HOLD_MS = 90;
// Width of the paper label as a share of the record. The stylesheet reads it as --label-size.
const LABEL_RATIO = 0.4;
// The deck's own proportions (in % of its width, see player.css), used until it has been measured.
const FALLBACK_ARM = createTonearmGeometry({
  pivotToCenter: 47.3, armLength: 50, centerBearing: 21.7, outerRadius: 31, innerRadius: 15, hanging: true,
});
const sameAngle = (a, b) => Math.abs(a - b) < 0.05;
// The deck may lengthen the arm by at most this fraction to reach the run-out grooves.
const MAX_ARM_STRETCH = 0.25;

function pointerAngle(event, centerX, centerY) {
  return Math.atan2(event.clientY - centerY, event.clientX - centerX) * (180 / Math.PI);
}

function cssLengthToPixels(value, reference) {
  const normalized = String(value || '').trim();
  if (!normalized) return 0;
  const number = Number.parseFloat(normalized);
  if (!Number.isFinite(number)) return 0;
  return normalized.endsWith('%') ? (number / 100) * reference : number;
}

function formatTime(seconds) {
  if (!seconds || Number.isNaN(seconds)) return '0:00';
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.floor(seconds % 60).toString().padStart(2, '0');
  return `${minutes}:${remainder}`;
}

export function Turntable({
  currentSong,
  artwork,
  isPlaying,
  isBraking = false,
  isBuffering = false,
  progress = 0,
  duration = 0,
  rpm = 33,
  pitchModifier = 1,
  pitchRange = 0.08,
  queue = [],
  queueIndex = 0,
  onTogglePlay,
  onSeek,
  onScratchStart,
  onScratchVelocity,
  onScratchEnd,
  onNeedleLift,
  onEject,
  onLoadSong,
  onProgressPreview,
  onPitchChange,
  onPitchRangeChange,
  onRpmChange,
  showCrate = true,
}) {
  const deckRef = useRef(null);
  const vinylRef = useRef(null);
  const tonearmRef = useRef(null);
  const interactionRef = useRef(null);
  const longPressRef = useRef(null);
  const releasedTonearmResetRef = useRef(null);
  const previewProgressRef = useRef(null);
  const recordSwapIndexRef = useRef(null);
  const scratchHoldRef = useRef(null);
  const recordRotationRef = useRef(0);
  const motorVelocityRef = useRef(0);
  const motorFrameRef = useRef(null);
  const motorLastAtRef = useRef(0);
  const motorInertiaRef = useRef(null);
  const reducedMotionRef = useRef(false);
  const hasCurrentSong = Boolean(currentSong);
  const activeSongId = currentSong?.songKey || currentSong?.id || '';
  const lastSongIdRef = useRef(activeSongId);
  const safeProgress = Number.isFinite(Number(progress)) ? Number(progress) : 0;
  const safeDuration = Number.isFinite(Number(duration)) && Number(duration) > 0 ? Number(duration) : 0;
  const safeRpm = Number.isFinite(Number(rpm)) && Number(rpm) > 0 ? Number(rpm) : 33;
  const safePitchModifier = Number.isFinite(Number(pitchModifier)) && Number(pitchModifier) > 0 ? Number(pitchModifier) : 1;
  const safePitchRange = Number.isFinite(Number(pitchRange)) && Number(pitchRange) > 0 ? Number(pitchRange) : 0.08;
  const motorStateRef = useRef({
    hasCurrentSong,
    isPlaying,
    isBraking,
    isBuffering,
    dragMode: null,
    rpm: safeRpm,
    pitchModifier: safePitchModifier,
  });
  const motorCallbacksRef = useRef({ onScratchVelocity, onScratchEnd });
  const [dragMode, setDragMode] = useState(null);
  const [previewProgress, setPreviewProgress] = useState(null);
  const [armGeometry, setArmGeometry] = useState(null);
  const arm = armGeometry || FALLBACK_ARM;
  const [tonearmDragAngle, setTonearmDragAngle] = useState(null);
  const [releasedTonearmProgress, setReleasedTonearmProgress] = useState(null);
  const [needleLifted, setNeedleLifted] = useState(false);
  const [ejectReady, setEjectReady] = useState(false);
  const [recordSwapIndex, setRecordSwapIndex] = useState(null);
  const [recordOffset, setRecordOffset] = useState({ x: 0, y: 0 });

  const displayedProgress = clamp(previewProgress ?? safeProgress, 0, 100);
  const completed = safeDuration > 0 && displayedProgress >= 99.8 && !dragMode;
  const tonearmLifted = needleLifted || dragMode === 'tonearm' || dragMode === 'lifted' || completed;
  const tonearmAngle = dragMode === 'tonearm'
    ? (tonearmDragAngle ?? arm.angleForProgress(displayedProgress))
    : tonearmLifted
      ? arm.liftedAngle
      : arm.angleForProgress(releasedTonearmProgress ?? displayedProgress);
  const pitchDelta = (safePitchModifier - 1) * 100;
  const pitchPercent = pitchDelta.toFixed(1);
  const rpmLabel = safeRpm === 33 ? '33⅓' : String(safeRpm);

  const writeRecordRotation = useCallback(angle => {
    recordRotationRef.current = angle;
    vinylRef.current?.style.setProperty('--record-rotation', `${angle}deg`);
  }, []);

  const cancelMotorFrame = useCallback(() => {
    if (motorFrameRef.current == null) return;
    window.cancelAnimationFrame(motorFrameRef.current);
    motorFrameRef.current = null;
  }, []);

  const startMotorFrame = useCallback(() => {
    if (motorFrameRef.current != null) return;

    motorLastAtRef.current = performance.now();
    const tick = now => {
      motorFrameRef.current = null;
      const elapsedMs = Math.min(80, Math.max(0, now - motorLastAtRef.current));
      motorLastAtRef.current = now;
      const state = motorStateRef.current;
      const inertia = motorInertiaRef.current;

      if (state.dragMode === 'record') {
        motorVelocityRef.current = 0;
      } else if (state.dragMode === 'inertia' && inertia) {
        const inertiaElapsed = now - inertia.startedAt;
        const velocity = inertiaVelocity(inertia.initial, inertia.target, inertiaElapsed);
        motorVelocityRef.current = velocity * RADIANS_TO_DEGREES;
        motorCallbacksRef.current.onScratchVelocity?.(velocity);
        if (Math.abs(velocity - inertia.target) < 0.025 || inertiaElapsed > 1100) {
          motorVelocityRef.current = inertia.target * RADIANS_TO_DEGREES;
          motorCallbacksRef.current.onScratchVelocity?.(inertia.target);
          motorInertiaRef.current = null;
          motorCallbacksRef.current.onScratchEnd?.();
          setDragMode(null);
        }
      } else {
        const targetVelocity = calculateMotorTargetVelocity({
          isPlaying: state.isPlaying,
          isBuffering: state.isBuffering,
          hasCurrentSong: state.hasCurrentSong,
          dragMode: state.dragMode,
          rpm: state.rpm,
          pitchModifier: state.pitchModifier,
        });
        motorVelocityRef.current = stepMotorVelocity(
          motorVelocityRef.current,
          targetVelocity,
          elapsedMs,
          { isBraking: state.isBraking },
        );
      }

      if (!reducedMotionRef.current && state.dragMode !== 'record' && Math.abs(motorVelocityRef.current) > 0.001) {
        writeRecordRotation(recordRotationRef.current + (motorVelocityRef.current * elapsedMs / 1000));
      }

      if (vinylRef.current) {
        const isDecel = !state.isPlaying && Math.abs(motorVelocityRef.current) > 0.5;
        vinylRef.current.classList.toggle('turntable__vinyl--braking', isDecel || state.isBraking);
        vinylRef.current.classList.toggle('turntable__vinyl--paused', !isDecel && !state.isPlaying && !state.isBraking);
      }

      const targetVelocity = calculateMotorTargetVelocity(state);
      const isRunning = targetVelocity > 0;
      const isSettling = Math.abs(motorVelocityRef.current) > 0.05;
      const hasInertia = Boolean(state.dragMode === 'inertia' && motorInertiaRef.current);

      const needsFrame = state.hasCurrentSong
        && state.dragMode !== 'record'
        && (!reducedMotionRef.current || hasInertia)
        && (isRunning || isSettling || hasInertia);

      if (needsFrame) {
        motorFrameRef.current = window.requestAnimationFrame(tick);
      }
    };

    motorFrameRef.current = window.requestAnimationFrame(tick);
  }, [writeRecordRotation]);

  const beginInertia = (initialVelocity, resumeMotor = true) => {
    cancelMotorFrame();
    motorVelocityRef.current = initialVelocity * RADIANS_TO_DEGREES;
    motorInertiaRef.current = {
      initial: initialVelocity,
      // A record scratched while paused settles to rest instead of spinning back up.
      target: resumeMotor ? (2 * Math.PI) / vinylSecondsPerTurn(rpm, pitchModifier) : 0,
      startedAt: performance.now(),
    };
    setDragMode('inertia');
    startMotorFrame();
  };

  useEffect(() => {
    motorCallbacksRef.current = { onScratchVelocity, onScratchEnd };
  }, [onScratchEnd, onScratchVelocity]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    const updatePreference = () => {
      reducedMotionRef.current = mediaQuery.matches;
      if (mediaQuery.matches) {
        cancelMotorFrame();
      } else {
        const state = motorStateRef.current;
        if (calculateMotorTargetVelocity(state) > 0 || Math.abs(motorVelocityRef.current) > 0.05) {
          motorLastAtRef.current = performance.now();
          startMotorFrame();
        }
      }
    };
    updatePreference();
    mediaQuery.addEventListener?.('change', updatePreference);
    return () => mediaQuery.removeEventListener?.('change', updatePreference);
  }, [cancelMotorFrame, startMotorFrame]);

  useEffect(() => {
    motorStateRef.current = {
      hasCurrentSong,
      isPlaying,
      isBraking,
      isBuffering,
      dragMode,
      rpm,
      pitchModifier,
    };

    if (!hasCurrentSong) {
      motorInertiaRef.current = null;
      motorVelocityRef.current = 0;
      cancelMotorFrame();
      return;
    }

    const targetVelocity = calculateMotorTargetVelocity(motorStateRef.current);
    const isRunning = targetVelocity > 0;
    const isSettling = Math.abs(motorVelocityRef.current) > 0.05;
    const hasInertia = Boolean(dragMode === 'inertia' && motorInertiaRef.current);

    const needsFrame = hasCurrentSong
      && dragMode !== 'record'
      && (!reducedMotionRef.current || hasInertia)
      && (isRunning || isSettling || hasInertia);

    if (needsFrame) {
      startMotorFrame();
    } else if (!isSettling && !hasInertia) {
      cancelMotorFrame();
    }
  }, [cancelMotorFrame, dragMode, hasCurrentSong, isBraking, isBuffering, isPlaying, pitchModifier, rpm, startMotorFrame]);

  useEffect(() => {
    if (lastSongIdRef.current !== activeSongId) {
      lastSongIdRef.current = activeSongId;
      if (interactionRef.current) {
        interactionRef.current = null;
        setDragMode(null);
        setNeedleLifted(false);
        setPreviewProgress(null);
        setTonearmDragAngle(null);
        recordSwapIndexRef.current = null;
        setRecordSwapIndex(null);
        setRecordOffset({ x: 0, y: 0 });
        if (longPressRef.current) window.clearTimeout(longPressRef.current);
      }
      // Note: We deliberately preserve continuous rotation angle recordRotationRef.current
      // across track changes so the physical platter spins uninterrupted!
    }
  }, [activeSongId]);

  useEffect(() => {
    const resetInteraction = () => {
      interactionRef.current = null;
      motorInertiaRef.current = null;
      window.clearTimeout(longPressRef.current);
      window.clearTimeout(releasedTonearmResetRef.current);
      onScratchEnd?.();
      onNeedleLift?.(false);
      onProgressPreview?.(null);
    };
    const onVisibility = () => {
      if (document.hidden) {
        resetInteraction();
        cancelMotorFrame();
        setDragMode(null);
        setNeedleLifted(false);
        setPreviewProgress(null);
        setTonearmDragAngle(null);
        setRecordOffset({ x: 0, y: 0 });
      } else {
        const state = motorStateRef.current;
        const targetVelocity = calculateMotorTargetVelocity(state);
        const needsFrame = state.hasCurrentSong
          && state.dragMode !== 'record'
          && (!reducedMotionRef.current || (state.dragMode === 'inertia' && motorInertiaRef.current))
          && (targetVelocity > 0 || Math.abs(motorVelocityRef.current) > 0.05);
        if (needsFrame) {
          motorLastAtRef.current = performance.now();
          startMotorFrame();
        }
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      resetInteraction();
      cancelMotorFrame();
    };
  }, [cancelMotorFrame, onNeedleLift, onProgressPreview, onScratchEnd, startMotorFrame]);

  const updatePreviewProgress = nextProgress => {
    const boundedProgress = nextProgress == null ? null : clamp(nextProgress, 0, 100);
    previewProgressRef.current = boundedProgress;
    setPreviewProgress(boundedProgress);
    onProgressPreview?.(boundedProgress);
  };

  const clearRecordDragPreview = () => {
    recordSwapIndexRef.current = null;
    setRecordSwapIndex(null);
    setRecordOffset({ x: 0, y: 0 });
  };

  const clearReleasedTonearm = () => {
    if (releasedTonearmResetRef.current) window.clearTimeout(releasedTonearmResetRef.current);
    releasedTonearmResetRef.current = null;
    setReleasedTonearmProgress(null);
  };

  const holdReleasedTonearm = target => {
    if (releasedTonearmResetRef.current) window.clearTimeout(releasedTonearmResetRef.current);
    setReleasedTonearmProgress(target);
    releasedTonearmResetRef.current = window.setTimeout(() => {
      setReleasedTonearmProgress(current => current === target ? null : current);
      releasedTonearmResetRef.current = null;
    }, 700);
  };

  const clearLongPress = () => {
    if (longPressRef.current) window.clearTimeout(longPressRef.current);
    longPressRef.current = null;
  };

  const cancelInertia = () => {
    motorInertiaRef.current = null;
    if (dragMode === 'inertia') setDragMode(null);
  };

  const setLifted = lifted => {
    setNeedleLifted(lifted);
    onNeedleLift?.(lifted);
  };

  const beginRecordPointer = event => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (!duration) return;
    cancelInertia();
    const rect = vinylRef.current?.getBoundingClientRect();
    if (!rect) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const centerX = rect.left + (rect.width / 2);
    const centerY = rect.top + (rect.height / 2);
    interactionRef.current = {
      mode: 'record',
      pointerId: event.pointerId,
      centerX,
      centerY,
      startX: event.clientX,
      startY: event.clientY,
      startProgress: progress,
      wasPlaying: isPlaying,
      startRecordAngle: recordRotationRef.current,
      lastPointerAngle: pointerAngle(event, centerX, centerY),
      lastMoveAt: performance.now(),
      accumulatedDegrees: 0,
      lastVelocity: 0,
      moved: false,
      startedScratch: false,
      longPressed: false,
    };
    updatePreviewProgress(progress);
    clearReleasedTonearm();
    recordSwapIndexRef.current = null;
    setRecordSwapIndex(null);
    clearLongPress();
    longPressRef.current = window.setTimeout(() => {
      const interaction = interactionRef.current;
      if (!interaction || interaction.pointerId !== event.pointerId || interaction.moved) return;
      interaction.longPressed = true;
      setRecordOffset({ x: 0, y: 0 });
      setLifted(true);
      setDragMode('lifted');
    }, LONG_PRESS_MS);
  };

  const moveRecordPointer = event => {
    const interaction = interactionRef.current;
    if (!interaction || interaction.pointerId !== event.pointerId || interaction.mode !== 'record') return;
    event.preventDefault();
    if (interaction.longPressed) {
      setRecordOffset({ x: event.clientX - interaction.startX, y: event.clientY - interaction.startY });
      const horizontalDistance = event.clientX - interaction.startX;
      const candidateIndex = Math.abs(horizontalDistance) >= 120
        ? queueIndex + (horizontalDistance < 0 ? -1 : 1)
        : null;
      const replacementSong = Number.isInteger(candidateIndex) ? queue[candidateIndex] : null;
      recordSwapIndexRef.current = replacementSong ? candidateIndex : null;
      setRecordSwapIndex(recordSwapIndexRef.current);
      const rect = deckRef.current?.getBoundingClientRect();
      const inside = rect
        && event.clientX >= rect.left
        && event.clientX <= rect.right
        && event.clientY >= rect.top
        && event.clientY <= rect.bottom;
      setEjectReady(!inside || Boolean(replacementSong));
      return;
    }

    const distance = Math.hypot(event.clientX - interaction.startX, event.clientY - interaction.startY);
    if (!interaction.moved && distance < 8) return;
    if (!interaction.moved) {
      interaction.moved = true;
      clearLongPress();
      interaction.startedScratch = true;
      onScratchStart?.(isPlaying);
      setDragMode('record');
    }
    const nextPointerAngle = pointerAngle(event, interaction.centerX, interaction.centerY);
    const deltaDegrees = wrappedAngleDelta(interaction.lastPointerAngle, nextPointerAngle);
    const now = performance.now();
    const deltaSeconds = Math.max(0.001, (now - interaction.lastMoveAt) / 1000);
    const angularVelocity = (deltaDegrees * Math.PI) / (180 * deltaSeconds);
    interaction.accumulatedDegrees += deltaDegrees;
    interaction.lastPointerAngle = nextPointerAngle;
    interaction.lastMoveAt = now;
    interaction.lastVelocity = angularVelocity;
    writeRecordRotation(interaction.startRecordAngle + interaction.accumulatedDegrees);
    motorVelocityRef.current = angularVelocity * RADIANS_TO_DEGREES;
    const secondsMoved = (interaction.accumulatedDegrees / 360) * (60 / rpm);
    updatePreviewProgress(interaction.startProgress + ((secondsMoved / duration) * 100));
    onScratchVelocity?.(angularVelocity);
    // No pointer events arrive once the hand stops, so without this the audio would keep
    // "scratching" at the last speed. A record held still is silent.
    window.clearTimeout(scratchHoldRef.current);
    scratchHoldRef.current = window.setTimeout(() => {
      if (interactionRef.current !== interaction) return;
      interaction.lastVelocity = 0;
      motorVelocityRef.current = 0;
      onScratchVelocity?.(0);
    }, SCRATCH_HOLD_MS);
  };

  const finishRecordPointer = event => {
    const interaction = interactionRef.current;
    if (!interaction || interaction.pointerId !== event.pointerId) return;
    event.preventDefault();
    clearLongPress();
    window.clearTimeout(scratchHoldRef.current);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);

    if (interaction.longPressed) {
      const shouldEject = ejectReady;
      const replacementIndex = recordSwapIndexRef.current;
      const replacementSong = Number.isInteger(replacementIndex) ? queue[replacementIndex] : null;
      interactionRef.current = null;
      setEjectReady(false);
      updatePreviewProgress(null);
      clearRecordDragPreview();
      setDragMode(null);
      setLifted(false);
      if (replacementSong) onLoadSong?.(replacementSong);
      else if (shouldEject) onEject?.();
      return;
    }

    const target = clamp(previewProgressRef.current ?? progress, 0, 100);
    interactionRef.current = null;
    updatePreviewProgress(null);
    clearRecordDragPreview();
    if (interaction.startedScratch) {
      onSeek?.(target);
      setDragMode('inertia');
      beginInertia(interaction.lastVelocity, interaction.wasPlaying);
    } else {
      setDragMode(null);
      onTogglePlay?.();
    }
  };

  // Where the tonearm pivots, in viewport pixels. Prefer the arm's real transform origin, which
  // stays right whatever the CSS does, and fall back to the layout variables.
  const tonearmPivot = () => {
    const arm = tonearmRef.current;
    const parent = arm?.offsetParent;
    if (arm && parent) {
      const origin = window.getComputedStyle(arm).transformOrigin.split(' ').map(Number.parseFloat);
      if (origin.length >= 2 && origin.every(Number.isFinite)) {
        const parentRect = parent.getBoundingClientRect();
        return { x: parentRect.left + parent.clientLeft + arm.offsetLeft + origin[0], y: parentRect.top + parent.clientTop + arm.offsetTop + origin[1] };
      }
    }
    const deck = deckRef.current;
    const rect = deck?.getBoundingClientRect();
    if (!rect) return null;
    const deckStyle = window.getComputedStyle(deck);
    const tonearmTop = cssLengthToPixels(deckStyle.getPropertyValue('--tonearm-top'), rect.height) || (rect.height * 0.13);
    const tonearmRight = cssLengthToPixels(deckStyle.getPropertyValue('--tonearm-right'), rect.width) || (rect.width * 0.02);
    const pivotOffset = cssLengthToPixels(deckStyle.getPropertyValue('--tonearm-pivot-offset'), rect.width) || 16;
    const tonearmHeight = tonearmRef.current?.offsetHeight || 32;
    return { x: rect.right - tonearmRight - pivotOffset, y: rect.top + tonearmTop + (tonearmHeight / 2) };
  };

  const tonearmAngleFromPointer = event => {
    const pivot = tonearmPivot();
    if (!pivot) return arm.startAngle;
    const rawAngle = pointerAngle(event, pivot.x, pivot.y);
    let angle = 180 - rawAngle;
    if (angle > 180) angle -= 360;
    if (angle < -180) angle += 360;
    return angle;
  };

  const beginTonearmPointer = event => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (!duration) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    interactionRef.current = {
      mode: 'tonearm',
      pointerId: event.pointerId,
      wasPlaying: isPlaying,
      pointerAngleOffset: arm.angleForProgress(progress) - tonearmAngleFromPointer(event),
    };
    setTonearmDragAngle(arm.angleForProgress(progress));
    clearReleasedTonearm();
    setLifted(true);
    updatePreviewProgress(progress);
    setDragMode('tonearm');
  };

  const moveTonearmPointer = event => {
    const interaction = interactionRef.current;
    if (!interaction || interaction.pointerId !== event.pointerId || interaction.mode !== 'tonearm') return;
    event.preventDefault();
    const nextAngle = clamp(
      tonearmAngleFromPointer(event) + interaction.pointerAngleOffset,
      Math.min(arm.startAngle, arm.endAngle),
      Math.max(arm.startAngle, arm.endAngle),
    );
    setTonearmDragAngle(nextAngle);
    updatePreviewProgress(arm.progressForAngle(nextAngle));
  };

  const finishTonearmPointer = event => {
    const interaction = interactionRef.current;
    if (!interaction || interaction.pointerId !== event.pointerId || interaction.mode !== 'tonearm') return;
    event.preventDefault();
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    const target = clamp(previewProgressRef.current ?? progress, 0, 100);
    interactionRef.current = null;
    updatePreviewProgress(null);
    clearRecordDragPreview();
    holdReleasedTonearm(target);
    setTonearmDragAngle(null);
    setDragMode(null);
    setLifted(false);
    onSeek?.(target);

  };

  const cancelPointer = event => {
    if (interactionRef.current?.pointerId !== event.pointerId) return;
    interactionRef.current = null;
    clearLongPress(); cancelInertia(); clearRecordDragPreview(); window.clearTimeout(scratchHoldRef.current);
    updatePreviewProgress(null); setTonearmDragAngle(null); setDragMode(null); setLifted(false);
    onScratchEnd?.();
  };

  const handleDrop = event => {
    event.preventDefault();
    const key = event.dataTransfer?.getData('application/x-sisic-song') || event.dataTransfer?.getData('text/plain');
    const song = queue.find(item => (item.songKey || item.id) === key);
    if (song) onLoadSong?.(song);
  };

  const handleVinylKeyDown = event => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key) || !duration) return;
    event.preventDefault();
    const direction = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 1 : -1;
    onSeek?.(clamp(progress + (direction * Math.max(1, Math.min(5, duration / 100)) / duration * 100), 0, 100));
    writeRecordRotation(recordRotationRef.current + (direction * 30));
  };

  const handleTonearmKeyDown = event => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) || !duration) return;
    event.preventDefault();
    const target = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? 100
        : clamp(progress + ((event.key === 'ArrowRight' || event.key === 'ArrowUp') ? 1 : -1), 0, 100);
    onSeek?.(target);
  };

  // Solve the arm's sweep from the rendered deck so the stylus tracks the grooves at every
  // breakpoint. Layouts change the arm length, pivot and record size, so fixed angles land the
  // stylus short of the outer groove or well before the label.
  useEffect(() => {
    const deck = deckRef.current;
    if (!deck) return undefined;
    // Reads the deck's real geometry. Returns null if anything needed is missing.
    const read = () => {
      const vinyl = vinylRef.current;
      const label = deck.querySelector('.turntable__label');
      const stylus = deck.querySelector('.turntable__stylus');
      const pivot = tonearmPivot();
      if (!vinyl || !label || !stylus || !pivot) return null;
      const vinylRect = vinyl.getBoundingClientRect();
      const stylusRect = stylus.getBoundingClientRect();
      const centerX = vinylRect.left + (vinylRect.width / 2);
      const centerY = vinylRect.top + (vinylRect.height / 2);
      const recordRadius = vinyl.offsetWidth / 2;
      const labelRadius = label.offsetWidth / 2;
      const stylusX = stylusRect.left + (stylusRect.width / 2);
      const stylusY = stylusRect.top + (stylusRect.height / 2);
      // The stylus is mounted on the headshell, slightly off the arm's own axis. Compare the
      // arm's rendered rotation with the stylus's actual bearing and fold the difference in;
      // otherwise the needle lands a few percent of the radius away from the requested groove.
      const rendered = new DOMMatrixReadOnly(window.getComputedStyle(tonearmRef.current || deck).transform);
      const renderedAngle = Math.atan2(-rendered.b, rendered.a) * RADIANS_TO_DEGREES;
      const stylusBearing = Math.atan2(stylusY - pivot.y, pivot.x - stylusX) * RADIANS_TO_DEGREES;
      return {
        pivotToCenter: Math.hypot(pivot.x - centerX, pivot.y - centerY),
        armLength: Math.hypot(pivot.x - stylusX, pivot.y - stylusY),
        centerBearing: (Math.atan2(centerY - pivot.y, pivot.x - centerX) * RADIANS_TO_DEGREES) - (stylusBearing - renderedAngle),
        outerRadius: recordRadius * 0.93,
        innerRadius: labelRadius + ((recordRadius - labelRadius) * 0.12),
        hanging: true,
      };
    };
    const measure = () => {
      if (interactionRef.current) return;
      // Start from the stylesheet's arm length so a resize never compounds an earlier adjustment.
      deck.style.removeProperty('--tonearm-width');
      let inputs = read();
      const arm = tonearmRef.current;
      if (inputs && arm) {
        // A rigid arm reaches no closer than |pivot distance - arm length| to the record centre.
        // On narrow layouts the stylesheet's arm is too short to reach the run-out, so the needle
        // would stop partway across the grooves. Lengthen it by exactly the shortfall (capped).
        const shortfall = (inputs.pivotToCenter - inputs.innerRadius) - inputs.armLength;
        if (shortfall > 0.5) {
          const boost = Math.min(shortfall + 1, arm.offsetWidth * MAX_ARM_STRETCH);
          deck.style.setProperty('--tonearm-width', `${arm.offsetWidth + boost}px`);
          inputs = read() || inputs;
        }
      }
      const next = inputs ? createTonearmGeometry(inputs) : null;
      // Keep the current object when nothing moved, so a resize does not re-render the deck.
      setArmGeometry(previous => (previous && next
        && sameAngle(previous.startAngle, next.startAngle)
        && sameAngle(previous.endAngle, next.endAngle)
        && sameAngle(previous.liftedAngle, next.liftedAngle) ? previous : next));
    };
    measure();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    observer?.observe(deck);
    return () => observer?.disconnect();
    // The pivot helper only reads refs and CSS, so it is not a dependency.
  }, [hasCurrentSong]);

  useEffect(() => () => {
    clearLongPress();
    window.clearTimeout(scratchHoldRef.current);
    motorInertiaRef.current = null;
    if (releasedTonearmResetRef.current) window.clearTimeout(releasedTonearmResetRef.current);
  }, []);

  if (!currentSong) return null;

  const crateSongs = selectUpcomingQueueItems({ queue, queueIndex, currentSong }).slice(0, 5).map(({ song }) => song);
  const swapSong = recordSwapIndex == null ? null : queue[recordSwapIndex];
  const motorRunning = calculateMotorTargetVelocity({
    isPlaying,
    isBuffering,
    hasCurrentSong,
    dragMode,
    rpm: safeRpm,
    pitchModifier: safePitchModifier,
  }) > 0;

  const status = dragMode === 'record'
    ? `Moving to ${formatTime((displayedProgress / 100) * safeDuration)}`
    : dragMode === 'tonearm'
      ? `Needle at ${formatTime((displayedProgress / 100) * safeDuration)}`
    : dragMode === 'inertia'
      ? 'Back up to speed'
      : dragMode === 'lifted'
        ? (swapSong
          ? `Let go to play ${displayTrackTitle(swapSong.track)}`
          : (ejectReady ? 'Let go off the deck to stop' : 'Record lifted. Drag left or right to change song'))
        : completed
          ? 'Finished'
          : isBuffering
            ? 'Loading…'
            : isBraking
              ? 'Slowing down'
              : !isPlaying
                ? 'Paused'
                : `${rpmLabel} rpm${Number(pitchPercent) ? ` · pitch ${pitchDelta > 0 ? '+' : ''}${pitchPercent}%` : ''}`;

  return (
    <div className="turntable-shell">
      <div
        ref={deckRef}
        className={`turntable ${dragMode ? `turntable--${dragMode}` : ''} ${ejectReady ? 'turntable--eject-ready' : ''}`}
        onDragOver={event => event.preventDefault()}
        onDrop={handleDrop}
      >
        <div
          className="turntable__platter-bed"
          style={{ '--eject-x': `${recordOffset.x}px`, '--eject-y': `${recordOffset.y}px`, '--label-size': `${LABEL_RATIO * 100}%` }}
        >
          <div
            ref={vinylRef}
            className={`turntable__vinyl turntable__vinyl--motor ${isBraking ? 'turntable__vinyl--braking' : ''} ${!motorRunning && !isBraking ? 'turntable__vinyl--paused' : ''} ${isBuffering ? 'turntable__vinyl--buffering' : ''}`}
            role="slider"
            tabIndex={0}
            aria-label="Vinyl record scrubber"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(displayedProgress)}
            aria-valuetext={formatTime((displayedProgress / 100) * safeDuration)}
            onPointerDown={beginRecordPointer}
            onPointerMove={moveRecordPointer}
            onPointerUp={finishRecordPointer}
            onPointerCancel={cancelPointer} onLostPointerCapture={cancelPointer}
            onKeyDown={handleVinylKeyDown}
          >
            <div className="turntable__vinyl-surface" aria-hidden="true">
              <RecordSurface labelRatio={LABEL_RATIO} />
              <div className="turntable__label">{artwork}</div>
            </div>
          </div>
          {/* The lamp stays put while the record turns under it. */}
          <span className="turntable__light" aria-hidden="true" />
          <span className="turntable__spindle" aria-hidden="true" />
        </div>
        <span className="turntable__armbase" aria-hidden="true" />
        <span className="turntable__armrest" aria-hidden="true" />

        <button
          type="button"
          ref={tonearmRef}
          className={`turntable__tonearm ${tonearmLifted ? 'turntable__tonearm--lifted' : ''} ${dragMode === 'tonearm' ? 'turntable__tonearm--dragging' : ''}`}
          style={{ '--tonearm-angle': `${tonearmAngle}deg` }}
          role="slider"
          aria-label="Tonearm song position"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(displayedProgress)}
          aria-valuetext={formatTime((displayedProgress / 100) * safeDuration)}
          onPointerDown={beginTonearmPointer}
          onPointerMove={moveTonearmPointer}
          onPointerUp={finishTonearmPointer}
          onPointerCancel={cancelPointer} onLostPointerCapture={cancelPointer}
          onKeyDown={handleTonearmKeyDown}
        >
          <svg viewBox="0 0 560 120" aria-hidden="true" focusable="false">
            <path className="turntable__arm-grab" d="M470 60H340C270 60 240 88 180 88C150 88 130 82 112 74L36 44" />
            <path className="turntable__arm-tube" d="M470 60H340C270 60 240 88 180 88C150 88 130 82 108 72" />
            <path className="turntable__arm-shine" d="M470 57H340C268 57 240 85 180 85C151 85 131 79 109 69.5" />
            <g transform="translate(112 74) rotate(21.5)">
              <rect className="turntable__arm-collar" x="-12" y="-9" width="16" height="18" rx="3" />
              <path className="turntable__headshell" d="M-12 -14H-62C-72 -14 -80 -9 -80 0S-72 14 -62 14H-12Z" />
              <path className="turntable__finger" d="M-52 -14L-60 -34" />
              <rect className="turntable__cartridge" x="-74" y="-8" width="34" height="16" rx="2" />
              <circle className="turntable__stylus" cx="-68" cy="0" r="3" />
            </g>
            <rect className="turntable__counterweight" x="497" y="36" width="44" height="48" rx="6" />
            <path className="turntable__counterweight-line" d="M508 38V82M514 38V82" />
            <path className="turntable__arm-tube" d="M470 60H500" />
            <circle className="turntable__gimbal" cx="470" cy="60" r="25" />
            <circle className="turntable__gimbal-cap" cx="470" cy="60" r="11" />
          </svg>
        </button>

      </div>

      <div className="turntable__controls" role="group" aria-label="Turntable controls">
        <button type="button" className={`turntable__start ${motorRunning ? 'is-on' : ''}`} onClick={onTogglePlay} aria-label={motorRunning ? 'Stop the platter' : 'Start the platter'}>
          <span aria-hidden="true">Start<br />Stop</span>
        </button>
        <div className="turntable__rpm-control" role="group" aria-label="Turntable speed">
          <button type="button" className={safeRpm === 33 ? 'is-active' : ''} aria-pressed={safeRpm === 33} aria-label="33⅓ rpm" onClick={() => onRpmChange?.(33)}>33</button>
          <button type="button" className={safeRpm === 45 ? 'is-active' : ''} aria-pressed={safeRpm === 45} aria-label="45 rpm" onClick={() => onRpmChange?.(45)}>45</button>
        </div>
        <div className="turntable__pitch-control">
          <span className="turntable__pitch-label">Pitch</span>
          <input
            type="range"
            min={1 - safePitchRange}
            max={1 + safePitchRange}
            step="0.001"
            value={safePitchModifier}
            onChange={event => onPitchChange?.(Number(event.target.value))}
            onDoubleClick={() => onPitchChange?.(1)}
            aria-label="Pitch fader"
            aria-valuetext={`${pitchPercent}%`}
            title="Pitch. Double-click to reset"
          />
          <button type="button" onClick={() => onPitchRangeChange?.(safePitchRange >= 0.16 ? 0.08 : 0.16)} aria-label={`Pitch range ±${Math.round(safePitchRange * 100)}%`} title="Change the pitch range">
            ±{Math.round(safePitchRange * 100)}
          </button>
        </div>
      </div>
      <p className="turntable__readout" aria-live="polite">{status}</p>

      {showCrate && (
        <aside className="turntable__crate" aria-label="Vinyl crate">
          <div className="turntable__crate-heading"><span>CRATE</span><small>click a record to load · drag the disc to switch</small></div>
          <div className="turntable__crate-list">
            {crateSongs.map(song => {
              const key = song.songKey || song.id;
              return (
                <button
                  type="button"
                  className="turntable__jacket"
                  key={key}
                  onClick={() => onLoadSong?.(song)}
                >
                  <span className="turntable__jacket-art">{song.track?.charAt(0) || '♪'}</span>
                  <span><strong>{displayTrackTitle(song.track)}</strong><small>{song.artist}</small></span>
                </button>
              );
            })}
            {!crateSongs.length && <p className="turntable__crate-empty">Queue another record to fill the crate.</p>}
          </div>
        </aside>
      )}
    </div>
  );
}
