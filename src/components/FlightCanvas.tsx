/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useRef, useState } from 'react';
import { Telemetry, FlightMode, EnvironmentSettings, RingGate, CargoPackage, Vector3, DronePreset } from '../types';
import { droneAudio } from '../audio';
import { Gamepad, HelpCircle, Magnet, RotateCcw, ShieldAlert, Sparkles, Navigation, Eye, Play, Pause, SkipBack, History, Download, Upload } from 'lucide-react';
import { TelemetryHUD } from './TelemetryHUD';

export interface RecordedFrame {
  // Drone dynamics
  rx: number;
  ry: number;
  rz: number;
  vx: number;
  vy: number;
  vz: number;
  pitch: number;
  roll: number;
  yaw: number;
  dpitch: number;
  droll: number;
  dyaw: number;
  throttle: number;
  battery: number;
  voltage: number;
  tempC: number;
  activeMotorV: [number, number, number, number];

  // Cargo Dynamics
  cargoX: number;
  cargoY: number;
  cargoZ: number;
  cargoVx: number;
  cargoVy: number;
  cargoVz: number;
  cargoAttached: boolean;
  cargoDelivered: boolean;

  // Mission Info
  winchStatus: 'IDLE' | 'DEPLOYED' | 'LOCKED';
  gates: Array<{ id: string; passed: boolean; active: boolean }>;
  gatesPassedCount: number;
  score: number;
  timeElapsed: number;
  activeMissionId: string;
}

interface FlightCanvasProps {
  mode: FlightMode;
  environment: EnvironmentSettings;
  dronePreset: DronePreset;
  currentMissionId: string;
  onTelemetryUpdate: (telemetry: Telemetry) => void;
  onMissionStatusUpdate: (text: string, isSuccess: boolean, score: number) => void;
  resetTrigger: number;
  telemetry: Telemetry;
  missionName: string;
  missionStatusText: string;
  isMissionSuccess: boolean;
  score: number;
  hasCargo: boolean;
  cargoDelivered: boolean;
  invertPitch?: boolean;
  isPanelOpen?: boolean;
}

export const FlightCanvas: React.FC<FlightCanvasProps> = ({
  mode,
  environment,
  dronePreset,
  currentMissionId,
  onTelemetryUpdate,
  onMissionStatusUpdate,
  resetTrigger,
  telemetry,
  missionName,
  missionStatusText,
  isMissionSuccess,
  score,
  hasCargo,
  cargoDelivered,
  invertPitch = false,
  isPanelOpen = true,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // View state: 'FPV', 'CHASE', 'SPECTATOR' or 'ORBIT'
  const [cameraView, setCameraView] = useState<'FPV' | 'CHASE' | 'SPECTATOR' | 'ORBIT'>('FPV');
  const [isVrMode, setIsVrMode] = useState<boolean>(false);

  // Flight Data Recorder (FDR) state management
  const [isReplayMode, _setReplayMode] = useState(false);
  const isReplayModeRef = useRef(false);
  const setReplayMode = (val: boolean) => {
    isReplayModeRef.current = val;
    _setReplayMode(val);
  };

  const [isPlayingReplay, _setPlayingReplay] = useState(false);
  const isPlayingReplayRef = useRef(false);
  const setPlayingReplay = (val: boolean) => {
    isPlayingReplayRef.current = val;
    _setPlayingReplay(val);
  };

  const [replaySpeed, _setReplaySpeed] = useState(1.0);
  const replaySpeedRef = useRef(1.0);
  const updateReplaySpeed = (val: number) => {
    replaySpeedRef.current = val;
    _setReplaySpeed(val);
  };

  const [replayIndex, _setReplayIndex] = useState(0);
  const replayIndexRef = useRef(0);
  const setReplayIndex = (val: number) => {
    _setReplayIndex(val);
  };
  const updateReplayIndex = (val: number) => {
    replayIndexRef.current = val;
    _setReplayIndex(val);
  };

  const [hasLastFlight, setHasLastFlight] = useState(false);

  // In-memory telemetry frames for recording & playback
  const activeSessionFrames = useRef<RecordedFrame[]>([]);
  const lastSessionFrames = useRef<RecordedFrame[]>([]);

  // Winch connection status in UI
  const [winchStatus, setWinchStatus] = useState<'IDLE' | 'DEPLOYED' | 'LOCKED'>('IDLE');

  // Non-blocking toast notification (replaces native browser alerts)
  const [toast, setToast] = useState<{ msg: string; type: 'info' | 'success' | 'error' } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const showToast = (msg: string, type: 'info' | 'success' | 'error' = 'info') => {
    setToast({ msg, type });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
  };

  // Ref-mirror invertPitch so 60fps loop reads latest preference without resetting RAF
  const invertPitchRef = useRef(invertPitch);
  useEffect(() => {
    invertPitchRef.current = invertPitch;
  }, [invertPitch]);

  // Virtual Joystick inputs (for touch & dragging)
  const [leftStick, setLeftStick] = useState({ x: 0, y: 0 }); // Throttle (y), Yaw (x)
  const [rightStick, setRightStick] = useState({ x: 0, y: 0 }); // Roll (x), Pitch (y)
  const isDraggingLeft = useRef(false);
  const isDraggingRight = useRef(false);

  // Local game states
  const scores = useRef(0);
  const activeCrash = useRef(false);
  const crashAnimationTimer = useRef(0);
  const crashPos = useRef<Vector3>({ x: 0, y: 0, z: 0 });
  const timeElapsed = useRef(0);
  const gatesPassedCount = useRef(0);

  // Setup Drone Physical variables with refs to keep 60fps loop clean and in sync
  const droneState = useRef({
    rx: 0, ry: 0, rz: 0,     // Positions
    vx: 0, vy: 0, vz: 0,     // Velocities
    pitch: 0, roll: 0, yaw: 0, // Attitudes (radians)
    dpitch: 0, droll: 0, dyaw: 0, // Angular speeds
    throttle: 0,
    battery: 100,
    voltage: 16.8,
    tempC: 38,
    activeMotorV: [0, 0, 0, 0] as [number, number, number, number],
  });

  // Fixed-wing aerodynamic telemetry refs & wingtip vortex trails
  const airspeedRef = useRef<number>(0);
  const isStallingRef = useRef<boolean>(false);
  const aoaDegRef = useRef<number>(0);
  const wingTrailLeft = useRef<Vector3[]>([]);
  const wingTrailRight = useRef<Vector3[]>([]);

  // Screen shake intensity (0..1) for forgiving ground impacts
  const screenShakeRef = useRef<number>(0);

  // Runway Takeoff & Landing mission progression
  const runwayPhaseRef = useRef<'TAKEOFF' | 'APPROACH' | 'LANDING' | 'DONE'>('TAKEOFF');
  const maxSinkOnTouchdownRef = useRef<number>(0);

  // Gamepad / RC Controller support state
  const [gamepadName, setGamepadName] = useState<string | null>(null);
  const prevGamepadButtonsRef = useRef<boolean[]>([]);

  // Deterministic 3D scenery objects initialized once
  const starsRef = useRef<Array<{ az: number; el: number; size: number; phase: number }>>(
    Array.from({ length: 110 }, (_, i) => ({
      az: ((i * 137.508) % 360) * (Math.PI / 180),
      el: 0.06 + ((i * 29) % 75) / 100,
      size: 0.8 + ((i * 17) % 10) * 0.14,
      phase: i * 0.73,
    }))
  );

  const cloudsRef = useRef<Array<{ x: number; y: number; z: number; scale: number; puffs: Array<{ dx: number; dy: number; dz: number; r: number }> }>>(
    Array.from({ length: 26 }, (_, i) => {
      const ang = (i / 26) * Math.PI * 2 + (i % 3) * 0.25;
      const dist = 80 + ((i * 89) % 440);
      return {
        x: Math.cos(ang) * dist,
        y: 55 + ((i * 19) % 40),
        z: Math.sin(ang) * dist,
        scale: 1.2 + ((i * 13) % 7) * 0.18,
        puffs: [
          { dx: 0, dy: 0, dz: 0, r: 10.5 },
          { dx: -8.5, dy: -1.4, dz: 2.2, r: 8.0 },
          { dx: 9.0, dy: -1.1, dz: -2.0, r: 8.4 },
          { dx: 2.8, dy: 3.1, dz: 1.6, r: 7.2 },
        ],
      };
    })
  );

  const treesRef = useRef<Array<{ x: number; z: number; h: number; r: number }>>(
    (() => {
      const list: Array<{ x: number; z: number; h: number; r: number }> = [];
      for (let i = 0; i < 80; i++) {
        const ang = (i / 80) * Math.PI * 2 + (i % 5) * 0.08;
        const rad = 42 + ((i * 83) % 455);
        const x = Math.cos(ang) * rad;
        const z = Math.sin(ang) * rad;
        // Keep clear of runway corridor, cargo pads, and launch area
        if (Math.abs(x) < 18 && z > -105 && z < 115) continue;
        if (Math.hypot(x - 40, z - 15) < 14) continue;
        if (Math.hypot(x + 30, z - 20) < 14) continue;
        if (Math.hypot(x - 20, z + 10) < 14) continue;
        list.push({ x, z, h: 7 + ((i * 7) % 8), r: 2.8 + ((i * 5) % 4) * 0.55 });
      }
      return list;
    })()
  );

  const mountainRidgeRef = useRef<Array<{ ang: number; h: number }>>(
    Array.from({ length: 56 }, (_, i) => ({
      ang: (i / 56) * Math.PI * 2,
      h: 42 + Math.abs(Math.sin(i * 0.72)) * 52 + Math.abs(Math.cos(i * 1.9)) * 34,
    }))
  );

  const windDustRef = useRef<Array<{ x: number; y: number; z: number }>>(
    Array.from({ length: 38 }, (_, i) => ({
      x: ((i * 37) % 60) - 30,
      y: 1 + ((i * 19) % 26),
      z: ((i * 53) % 60) - 30,
    }))
  );

  // Orthonormal body basis matching project3D (Forward F, Right R, Up U)
  const getAircraftBasis = (pitch: number, roll: number, yaw: number) => {
    const sY = Math.sin(yaw), cY = Math.cos(yaw);
    const sP = Math.sin(pitch), cP = Math.cos(pitch);
    const sR = Math.sin(roll), cR = Math.cos(roll);

    const F: Vector3 = { x: -sY * cP, y: sP, z: cY * cP };
    const R0: Vector3 = { x: cY, y: 0, z: sY };
    const U0: Vector3 = { x: sY * sP, y: cP, z: -cY * sP };

    const R: Vector3 = {
      x: R0.x * cR + U0.x * sR,
      y: R0.y * cR + U0.y * sR,
      z: R0.z * cR + U0.z * sR,
    };
    const U: Vector3 = {
      x: -R0.x * sR + U0.x * cR,
      y: -R0.y * sR + U0.y * cR,
      z: -R0.z * sR + U0.z * cR,
    };
    return { F, R, U };
  };

  // Level Ring Gates - Racing Mode
  const levelGates = useRef<RingGate[]>([]);
  // Cargo Winch challenge state
  const levelCargo = useRef<CargoPackage>({
    position: { x: 25, y: 0.5, z: 60 },
    velocity: { x: 0, y: 0, z: 0 },
    isAttached: false,
    isDelivered: false,
    weight: 1.2,
  });

  // Spin vectors of windmills
  const windmillAngles = useRef<number[]>([0, 1.2, 2.4]);

  // Keys active list
  const activeKeys = useRef<{ [key: string]: boolean }>({});

  // Reset the physical properties based on preset and mission
  const initializeSimulation = () => {
    scores.current = 0;
    activeCrash.current = false;
    crashAnimationTimer.current = 0;
    timeElapsed.current = 0;
    setWinchStatus('IDLE');

    // Default start positions (Fixed-wing launches airborne at cruise speed, except RUNWAY mission starts on threshold)
    const isFW = dronePreset === 'fixedwing';
    const isRunwayMission = currentMissionId === 'RUNWAY';
    wingTrailLeft.current = [];
    wingTrailRight.current = [];
    screenShakeRef.current = 0;
    runwayPhaseRef.current = 'TAKEOFF';
    maxSinkOnTouchdownRef.current = 0;
    airspeedRef.current = isFW && !isRunwayMission ? 17.5 : 0;
    isStallingRef.current = false;
    aoaDegRef.current = 0;

    droneState.current = {
      rx: 0,
      ry: isRunwayMission ? 0.25 : isFW ? 14 : 0,
      rz: isRunwayMission ? -38 : 0,
      vx: 0,
      vy: 0,
      vz: isFW && !isRunwayMission ? 17.5 : 0,
      pitch: 0, roll: 0, yaw: 0,
      dpitch: 0, droll: 0, dyaw: 0,
      throttle: isFW && !isRunwayMission ? 0.55 : 0,
      battery: 100,
      voltage: dronePreset === 'heavy' ? 25.2 : 16.8, // 4S for racer/fixed-wing, 6S for heavy
      tempC: 36,
      activeMotorV: isFW
        ? [isRunwayMission ? 0.05 : 0.55, 0.15, 0.02, 0.02]
        : [0.35, 0.35, 0.35, 0.35],
    };

    // Initialize level rings for racing
    gatesPassedCount.current = 0;
    levelGates.current = [
      { id: 'g1', position: { x: -5, y: 7, z: 45 }, radius: 5.5, yaw: 0, passed: false, active: true },
      { id: 'g2', position: { x: 45, y: 14, z: 65 }, radius: 5.5, yaw: -Math.PI / 4, passed: false, active: false },
      { id: 'g3', position: { x: 70, y: 22, z: 15 }, radius: 5.5, yaw: -Math.PI / 2, passed: false, active: false },
      { id: 'g4', position: { x: 25, y: 16, z: -35 }, radius: 5.5, yaw: -Math.PI, passed: false, active: false },
      { id: 'g5', position: { x: -35, y: 10, z: -10 }, radius: 5.5, yaw: Math.PI / 3, passed: false, active: false },
      { id: 'g6', position: { x: -20, y: 6, z: 20 }, radius: 5.5, yaw: Math.PI / 6, passed: false, active: false },
    ];

    // Reset cargo
    levelCargo.current = {
      position: { x: 40, y: 0.75, z: 15 },
      velocity: { x: 0, y: 0, z: 0 },
      isAttached: false,
      isDelivered: false,
      weight: dronePreset === 'heavy' ? 1.0 : 1.8, // Heavy loads are tough on light quads!
    };

    // Initial audio trigger to setup
    droneAudio.init();
    droneAudio.setVolume(environment.audioVolume);

    if (currentMissionId === 'RACING') {
      onMissionStatusUpdate('GATE 1/6: FLY INTO THE GREEN GLOWING RING', false, 0);
    } else if (currentMissionId === 'CARGO') {
      onMissionStatusUpdate('WINCH MISSION: SECURE AND HOVER-IFT THE AMBER CRATE', false, 0);
    } else if (isRunwayMission) {
      onMissionStatusUpdate('RUNWAY 36: THROTTLE UP AND CLIMB THROUGH DEPARTURE GATE', false, 0);
    } else if (isFW) {
      onMissionStatusUpdate('FIXED-WING UAV LAUNCHED: BANK LEFT/RIGHT TO CARVE TURNS', false, 0);
    } else {
      onMissionStatusUpdate('FREE FLIGHT SANDBOX: PRACTICE ROTATIONAL STICK DRIFTS', false, 0);
    }
  };

  // Redo calibration when preset changes or when reset triggered
  useEffect(() => {
    initializeSimulation();
  }, [dronePreset, currentMissionId, resetTrigger]);

  // Handle environment volume adjustments reactively
  useEffect(() => {
    droneAudio.setVolume(environment.audioVolume);
  }, [environment.audioVolume]);

  // Synchronous keyboard listener bindings
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Prevent browser spatial scrolling with gaming buttons
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' '].includes(e.key)) {
        e.preventDefault();
      }
      activeKeys.current[e.key] = true;

      // Handle custom utility keys
      if (e.key === 'c' || e.key === 'C') {
        setCameraView((prev) => {
          if (prev === 'FPV') return 'CHASE';
          if (prev === 'CHASE') return 'SPECTATOR';
          if (prev === 'SPECTATOR') return 'ORBIT';
          return 'FPV';
        });
      }
      if (e.key === 'v' || e.key === 'V') {
        setIsVrMode((prev) => !prev);
      }
      if (e.key === 'r' || e.key === 'R') {
        initializeSimulation();
      }
      if (e.key === 'm' || e.key === 'M') {
        // Toggle muting of synth
        const muted = (droneAudio as any).muted;
        droneAudio.setMute(!muted);
      }
      if (e.key === ' ') {
        handleWinchAction();
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      activeKeys.current[e.key] = false;
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [dronePreset, currentMissionId]);

  // Listen for USB Gamepad / RC Transmitter connect & disconnect events
  useEffect(() => {
    const syncGamepadLabel = () => {
      const pads = navigator.getGamepads ? navigator.getGamepads() : [];
      const active = Array.from(pads).find((p) => p && p.connected);
      setGamepadName(active ? active.id.slice(0, 26) : null);
    };
    syncGamepadLabel();
    window.addEventListener('gamepadconnected', syncGamepadLabel);
    window.addEventListener('gamepaddisconnected', syncGamepadLabel);
    return () => {
      window.removeEventListener('gamepadconnected', syncGamepadLabel);
      window.removeEventListener('gamepaddisconnected', syncGamepadLabel);
    };
  }, []);

  // Handle container resizing to update canvas resolution dynamically
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          // Sync drawing buffer dimensions directly matching the parent container
          canvas.width = width;
          canvas.height = height;
        }
      }
    });

    resizeObserver.observe(container);
    return () => {
      resizeObserver.disconnect();
    };
  }, []);

  const handleDoubleClick = () => {
    const viewport = document.getElementById('simulator-viewport');
    if (!viewport) return;

    if (!document.fullscreenElement) {
      if (viewport.requestFullscreen) {
        viewport.requestFullscreen().catch((err) => {
          console.error(`Fullscreen request failed: ${err.message}`);
        });
      } else if ((viewport as any).webkitRequestFullscreen) {
        (viewport as any).webkitRequestFullscreen();
      }
    } else {
      if (document.exitFullscreen) {
        //document.exitFullscreen();
      } else if ((document as any).webkitExitFullscreen) {
        //(document as any).webkitExitFullscreen();
      }
    }
  };

  const handleWinchAction = () => {
    if (currentMissionId !== 'CARGO') return;

    // Toggle cargo clasp
    const cargo = levelCargo.current;
    if (cargo.isAttached) {
      // Disconnect
      cargo.isAttached = false;
      setWinchStatus('IDLE');
      droneAudio.playWinchAttach();
    } else {
      // Detonate clasp test
      const dx = droneState.current.rx - cargo.position.x;
      const dy = droneState.current.ry - cargo.position.y;
      const dz = droneState.current.rz - cargo.position.z;
      const ropeLength = 10; // 10 meter cable

      // Hook up if within line coordinate reach of vertical rope
      const distanceGround = Math.sqrt(dx * dx + dz * dz);
      if (distanceGround < 3.5 && dy > 1.0 && dy < ropeLength + 1.5) {
        cargo.isAttached = true;
        setWinchStatus('LOCKED');
        droneAudio.playWinchAttach();
      }
    }
  };

  // Continuous loop runner page
  useEffect(() => {
    let animationFrameId: number;
    let lastTime = performance.now();

    const loop = (time: number) => {
      // Delta-time setup for stable framerate physics (seconds)
      let dt = (time - lastTime) / 1000;
      lastTime = time;

      // Ensure freeze frame lags don't break gravity integrals
      if (dt > 0.1) dt = 0.1;

      updatePhysics(dt);
      drawScene();

      // Trigger telemetry back up with React constraints
      const tele = droneState.current;
      onTelemetryUpdate({
        position: { x: tele.rx, y: tele.ry, z: tele.rz },
        velocity: { x: tele.vx, y: tele.vy, z: tele.vz },
        attitude: { pitch: tele.pitch, roll: tele.roll, yaw: tele.yaw },
        angularVelocity: { x: tele.dpitch, y: tele.droll, z: tele.dyaw },
        throttle: tele.throttle,
        motorOutputs: tele.activeMotorV,
        battery: Math.round(tele.battery),
        batteryVoltage: tele.voltage,
        currentDraw: tele.throttle > 0.05 ? 12 + tele.throttle * 24 : 1.2,
        flightTime: timeElapsed.current,
        signalStrength: Math.max(0, Math.min(100, Math.round(100 - Math.sqrt(tele.rx*tele.rx + tele.rz*tele.rz) * 0.11))),
        airspeed: dronePreset === 'fixedwing' ? airspeedRef.current : undefined,
        isStalling: dronePreset === 'fixedwing' ? isStallingRef.current : false,
        aoaDeg: dronePreset === 'fixedwing' ? aoaDegRef.current : undefined,
      });

      animationFrameId = requestAnimationFrame(loop);
    };

    animationFrameId = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(animationFrameId);
  }, [cameraView, isVrMode, currentMissionId, environment, mode, dronePreset]);

  // Simple Timer ticker (1s)
  useEffect(() => {
    const timer = setInterval(() => {
      if (!activeCrash.current && !isReplayModeRef.current) {
        timeElapsed.current += 1;
      }
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const applyReplayFrame = (idx: number) => {
    const list = lastSessionFrames.current;
    if (list.length === 0) return;
    
    // Clamp idx to safety boundaries
    const safeIdx = Math.max(0, Math.min(list.length - 1, idx));
    const frame = list[safeIdx];
    
    // 1. Update droneState.current
    droneState.current.rx = frame.rx;
    droneState.current.ry = frame.ry;
    droneState.current.rz = frame.rz;
    droneState.current.vx = frame.vx;
    droneState.current.vy = frame.vy;
    droneState.current.vz = frame.vz;
    droneState.current.pitch = frame.pitch;
    droneState.current.roll = frame.roll;
    droneState.current.yaw = frame.yaw;
    droneState.current.dpitch = frame.dpitch;
    droneState.current.droll = frame.droll;
    droneState.current.dyaw = frame.dyaw;
    droneState.current.throttle = frame.throttle;
    droneState.current.battery = frame.battery;
    droneState.current.voltage = frame.voltage;
    droneState.current.tempC = frame.tempC;
    droneState.current.activeMotorV = [...frame.activeMotorV] as [number, number, number, number];
    
    // 2. Update levelCargo.current
    levelCargo.current.position.x = frame.cargoX;
    levelCargo.current.position.y = frame.cargoY;
    levelCargo.current.position.z = frame.cargoZ;
    levelCargo.current.velocity.x = frame.cargoVx;
    levelCargo.current.velocity.y = frame.cargoVy;
    levelCargo.current.velocity.z = frame.cargoVz;
    levelCargo.current.isAttached = frame.cargoAttached;
    levelCargo.current.isDelivered = frame.cargoDelivered;
    
    // Set Winch UI status matching frame cargo
    setWinchStatus(frame.winchStatus);
    
    // 3. Update levelGates.current (to make rings green/red or passed correctly in replay)
    levelGates.current.forEach((gate, gIdx) => {
      const recordedGate = frame.gates[gIdx];
      if (recordedGate) {
        gate.passed = recordedGate.passed;
        gate.active = recordedGate.active;
      }
    });
    
    gatesPassedCount.current = frame.gatesPassedCount;
    scores.current = frame.score;
    timeElapsed.current = frame.timeElapsed;
  };

  const updatePhysics = (dt: number) => {
    // If replaying, override physics and advance the replay index!
    if (isReplayModeRef.current) {
      if (isPlayingReplayRef.current && lastSessionFrames.current.length > 0) {
        const fps = 60; // Approximate simulator tick frequency
        const deltaFrames = dt * fps * replaySpeedRef.current;
        let newIdx = replayIndexRef.current + deltaFrames;
        
        if (newIdx >= lastSessionFrames.current.length) {
          newIdx = 0; // loop replay from beginning automatically!
        }
        
        replayIndexRef.current = newIdx;
        setReplayIndex(newIdx); // update slider position
        applyReplayFrame(Math.floor(newIdx));
      }
      
      // Update replayed motor hums & sounds dynamically
      const d = droneState.current;
      const droneSpeed = Math.sqrt(d.vx * d.vx + d.vy * d.vy + d.vz * d.vz);
      droneAudio.update(d.throttle, d.activeMotorV, droneSpeed, dronePreset === 'fixedwing');
      return;
    }

    if (activeCrash.current) {
      crashAnimationTimer.current += dt;
      if (crashAnimationTimer.current > 1.8) {
        initializeSimulation();
      }
      return;
    }

    const d = droneState.current;
    const env = environment;

    const isFW = dronePreset === 'fixedwing';

    // --- Mass properties depending on preset ---
    const mass = isFW ? 1.2 : dronePreset === 'racer' ? 0.45 : 1.8;
    const maxThrust = isFW ? 19.0 : dronePreset === 'racer' ? 14.5 : 36.0;
    const rollRate = isFW ? 3.2 : dronePreset === 'racer' ? 4.8 : 2.4;
    const pitchRate = isFW ? 2.2 : dronePreset === 'racer' ? 4.8 : 2.4;
    const yawRate = isFW ? 1.4 : dronePreset === 'racer' ? 3.0 : 1.5;

    // Add extra weight of cargo package if winch locked
    const activeMass = mass + (levelCargo.current.isAttached ? levelCargo.current.weight : 0);

    // --- Manage user battery discharge ---
    const drainRate = isFW ? (0.008 + d.throttle * 0.085) : (0.01 + d.throttle * 0.14);
    d.battery = Math.max(0, d.battery - dt * drainRate);
    if (d.battery <= 0.1) {
      d.throttle = Math.max(0, d.throttle - dt * 0.4); // loose engine combustion power
      droneAudio.toggleBatteryBeep(false);
    } else if (d.battery < 25) {
      droneAudio.toggleBatteryBeep(true);
    } else {
      droneAudio.toggleBatteryBeep(false);
    }

    // --- Process user controls ---
    let throttleInput = d.throttle;
    let targetPitchSpeed = 0;
    let targetRollSpeed = 0;
    let targetYawSpeed = 0;

    // Left analog stick (throttle and yaw) & keyboards
    if (activeKeys.current['w'] || activeKeys.current['W']) {
      throttleInput = Math.min(1.0, throttleInput + dt * (isFW ? 0.9 : 1.5));
    }
    if (activeKeys.current['s'] || activeKeys.current['S']) {
      throttleInput = Math.max(0.0, throttleInput - dt * (isFW ? 0.9 : 1.5));
    }

    // Apply virtual joysticks if dragging
    if (isDraggingLeft.current) {
      throttleInput = Math.max(0, Math.min(1, throttleInput + leftStick.y * dt * 0.8));
      targetYawSpeed = leftStick.x * yawRate;
    }

    if (activeKeys.current['a'] || activeKeys.current['A']) {
      targetYawSpeed = yawRate;
    }
    if (activeKeys.current['d'] || activeKeys.current['D']) {
      targetYawSpeed = -yawRate;
    }

    // Right stick (Pitch & Roll)
    const pitchSign = isFW && invertPitchRef.current ? -1 : 1;
    if (isDraggingRight.current) {
      targetRollSpeed = rightStick.x * rollRate;
      targetPitchSpeed = rightStick.y * pitchRate * pitchSign;
    }

    if (activeKeys.current['ArrowUp']) {
      targetPitchSpeed = pitchRate * pitchSign;
    }
    if (activeKeys.current['ArrowDown']) {
      targetPitchSpeed = -pitchRate * pitchSign;
    }
    if (activeKeys.current['ArrowLeft']) {
      targetRollSpeed = rollRate;
    }
    if (activeKeys.current['ArrowRight']) {
      targetRollSpeed = -rollRate;
    }

    // --- USB Gamepad / RC Transmitter polling (Mode 2) ---
    if (navigator.getGamepads) {
      const pads = navigator.getGamepads();
      const pad = Array.from(pads).find((p) => p && p.connected);
      if (pad) {
        const dz = (v: number) => (Math.abs(v) < 0.06 ? 0 : v);
        const axYaw = dz(pad.axes[0] ?? 0);
        const axThr = dz(pad.axes[1] ?? 0);
        const axRoll = dz(pad.axes[2] ?? 0);
        const axPitch = dz(pad.axes[3] ?? 0);

        if (axThr !== 0) throttleInput = Math.max(0, Math.min(1, throttleInput - axThr * dt * 1.1));
        if (axYaw !== 0) targetYawSpeed = -axYaw * yawRate;
        if (axRoll !== 0) targetRollSpeed = -axRoll * rollRate;
        if (axPitch !== 0) targetPitchSpeed = -axPitch * pitchRate * pitchSign;

        const prevBtns = prevGamepadButtonsRef.current;
        const btnA = Boolean(pad.buttons[0]?.pressed);
        const btnY = Boolean(pad.buttons[3]?.pressed);
        const btnStart = Boolean(pad.buttons[9]?.pressed);

        if (btnA && !prevBtns[0]) handleWinchAction();
        if (btnY && !prevBtns[3]) {
          setCameraView((prev) => {
            if (prev === 'FPV') return 'CHASE';
            if (prev === 'CHASE') return 'SPECTATOR';
            if (prev === 'SPECTATOR') return 'ORBIT';
            return 'FPV';
          });
        }
        if (btnStart && !prevBtns[9]) initializeSimulation();
        prevGamepadButtonsRef.current = [btnA, false, false, btnY, false, false, false, false, false, btnStart];
      }
    }

    // Altitude hold cruise throttle assist for fixed-wing when user isn't pressing W/S (and airborne)
    if (isFW && mode === 'ALTHOLD' && d.ry > 1.5 && !activeKeys.current['w'] && !activeKeys.current['W'] && !activeKeys.current['s'] && !activeKeys.current['S'] && !isDraggingLeft.current) {
      const targetCruiseSpeed = 18.0;
      const speedErr = targetCruiseSpeed - airspeedRef.current;
      throttleInput = Math.max(0.15, Math.min(1.0, throttleInput + speedErr * 0.04 * dt));
    }

    d.throttle = throttleInput;

    // --- Wind vector (shared by both quad and fixed-wing) ---
    const windRad = (env.windDirection * Math.PI) / 180;
    const windVolatility = env.windGusts ? (1.0 + Math.sin(performance.now() * 0.002) * 0.4) : 1.0;

    // Smoothly decay impact screen shake
    if (screenShakeRef.current > 0) {
      screenShakeRef.current = Math.max(0, screenShakeRef.current - dt * 2.8);
    }

    // Drift clouds gently with live wind vector
    const cloudDriftX = Math.cos(windRad) * env.windSpeed * 0.25 * dt;
    const cloudDriftZ = Math.sin(windRad) * env.windSpeed * 0.25 * dt;
    cloudsRef.current.forEach((c) => {
      c.x += cloudDriftX;
      c.z += cloudDriftZ;
      if (c.x > 620) c.x -= 1240;
      if (c.x < -620) c.x += 1240;
      if (c.z > 620) c.z -= 1240;
      if (c.z < -620) c.z += 1240;
    });

    // Drift atmospheric wind-dust particles inside a box around the aircraft
    const dustVx = Math.cos(windRad) * (1.2 + env.windSpeed * 1.1);
    const dustVz = Math.sin(windRad) * (1.2 + env.windSpeed * 1.1);
    windDustRef.current.forEach((pt) => {
      pt.x += dustVx * dt;
      pt.z += dustVz * dt;
      if (pt.x - d.rx > 30) pt.x -= 60;
      if (pt.x - d.rx < -30) pt.x += 60;
      if (pt.z - d.rz > 30) pt.z -= 60;
      if (pt.z - d.rz < -30) pt.z += 60;
      if (pt.y < 0.8) pt.y = 24;
    });

    if (isFW) {
      // ================================================================
      // FIXED-WING AERODYNAMIC FLIGHT MODEL
      // ================================================================
      const windVx = Math.cos(windRad) * env.windSpeed * 0.65 * windVolatility;
      const windVz = Math.sin(windRad) * env.windSpeed * 0.65 * windVolatility;

      const airVx = d.vx - windVx;
      const airVy = d.vy;
      const airVz = d.vz - windVz;
      const airspeed = Math.sqrt(airVx * airVx + airVy * airVy + airVz * airVz);

      // Attitude control: FBW (ANGLE), AltHold (auto-level + climb damping), or ACRO (manual)
      if (mode === 'ANGLE' || mode === 'ALTHOLD') {
        const targetRoll = (targetRollSpeed / rollRate) * 0.95; // up to ~54° bank
        let targetPitch = (targetPitchSpeed / pitchRate) * 0.55; // up to ~31° pitch

        if (mode === 'ALTHOLD' && Math.abs(targetPitchSpeed) < 0.01) {
          // Gentle vertical speed stabilization toward level flight
          targetPitch = Math.max(-0.35, Math.min(0.35, -d.vy * 0.085));
        }

        // Gentle nose-drop recovery if stalling so player regains airspeed smoothly
        if (isStallingRef.current && targetPitch > -0.15) {
          targetPitch = -0.22;
        }

        d.roll += (targetRoll - d.roll) * Math.min(1, dt * 6.0);
        d.pitch += (targetPitch - d.pitch) * Math.min(1, dt * 4.5);

        // Coordinated bank-to-turn yaw coupling (banking left = +roll => turns left = +yaw)
        const bankTurnRate = Math.sin(d.roll) * (env.gravity / Math.max(9.0, airspeed)) * 1.15;
        d.yaw += (targetYawSpeed + bankTurnRate) * dt;
      } else {
        // ACRO manual aerobatic rolls, loops, and rudder yaw
        d.roll += targetRollSpeed * dt;
        d.pitch += targetPitchSpeed * dt;
        d.yaw += (targetYawSpeed + Math.sin(d.roll) * 0.35) * dt;
      }

      // Compute orthonormal aircraft body basis aligned with project3D camera
      const { F, R, U } = getAircraftBasis(d.pitch, d.roll, d.yaw);

      // Project relative air velocity onto body axes
      const forwardAir = airVx * F.x + airVy * F.y + airVz * F.z;
      const sideAir = airVx * R.x + airVy * R.y + airVz * R.z;
      const upAir = airVx * U.x + airVy * U.y + airVz * U.z;

      // Angle of Attack (alpha): positive when incoming airflow hits underside of wing
      const alpha = Math.atan2(-upAir, Math.max(1.0, Math.abs(forwardAir)));
      const aoaDeg = alpha * (180 / Math.PI);
      const stallAngle = 0.30; // ~17.2 deg
      const isStalling = forwardAir < 7.8 || Math.abs(alpha) > 0.33;

      airspeedRef.current = Math.max(0, forwardAir);
      aoaDegRef.current = aoaDeg;
      isStallingRef.current = isStalling;

      // Lift coefficient (linear slope up to stall, then smooth post-stall drop)
      let cl: number;
      if (Math.abs(alpha) <= stallAngle) {
        cl = 0.38 + 4.1 * alpha;
      } else {
        const sign = alpha >= 0 ? 1 : -1;
        const peakCl = 0.38 + 4.1 * stallAngle * sign;
        const over = Math.min(0.6, Math.abs(alpha) - stallAngle);
        cl = peakCl * Math.max(0.28, 1.0 - over * 1.6);
      }

      // Forces
      const rhoS = 0.098; // tuned so level cruise @ ~17.5 m/s balances 1.2kg * 9.81
      const vFwdSq = forwardAir > 0 ? forwardAir * forwardAir : 0;
      const liftMag = rhoS * vFwdSq * cl;

      // Rear pusher propeller thrust along body forward F
      const thrustMag = d.throttle * maxThrust;

      // Parasitic + induced aerodynamic drag opposing relative air velocity vector
      const cd = 0.026 + 0.009 * cl * cl + (isStalling ? 0.055 : 0);
      const dragMag = airspeed * airspeed * cd;
      const invSpeed = airspeed > 0.01 ? 1 / airspeed : 0;

      // Weathercock / vertical tail fin side-slip damping (resists lateral drifting)
      const sideForceMag = -sideAir * Math.max(2.0, Math.abs(forwardAir) * 0.55);

      // Sum all forces in world space
      let forceX = F.x * thrustMag + U.x * liftMag + R.x * sideForceMag - airVx * invSpeed * dragMag;
      let forceY = F.y * thrustMag + U.y * liftMag + R.y * sideForceMag - airVy * invSpeed * dragMag - activeMass * env.gravity;
      let forceZ = F.z * thrustMag + U.z * liftMag + R.z * sideForceMag - airVz * invSpeed * dragMag;

      // Weathercock pitch alignment gently guides velocity vector smoothly along nose when airborne
      const weathercock = 1.6;
      forceX += (F.x * forwardAir - airVx) * weathercock * (d.ry > 0.5 ? 1 : 0.3);
      forceZ += (F.z * forwardAir - airVz) * weathercock * (d.ry > 0.5 ? 1 : 0.3);

      // Single pusher prop telemetry output
      d.activeMotorV = [
        Math.max(0.02, Math.min(1.0, d.throttle)),
        Math.max(0.02, Math.min(1.0, d.throttle * 0.35)),
        0.02,
        0.02,
      ];

      // Integrate velocity & position
      d.vx += (forceX / activeMass) * dt;
      d.vy += (forceY / activeMass) * dt;
      d.vz += (forceZ / activeMass) * dt;

      // Cap extreme speeds for numerical safety
      const spd = Math.sqrt(d.vx * d.vx + d.vy * d.vy + d.vz * d.vz);
      if (spd > 45) {
        const sc = 45 / spd;
        d.vx *= sc;
        d.vy *= sc;
        d.vz *= sc;
      }

      d.rx += d.vx * dt;
      d.ry += d.vy * dt;
      d.rz += d.vz * dt;

      // Record wingtip vortex trails in world space when airborne
      if (d.ry > 0.5 && airspeed > 10) {
        const tipSpan = 2.6;
        const tailBack = -0.7;
        wingTrailLeft.current.push({
          x: d.rx - R.x * tipSpan + F.x * tailBack,
          y: d.ry - R.y * tipSpan + F.y * tailBack,
          z: d.rz - R.z * tipSpan + F.z * tailBack,
        });
        wingTrailRight.current.push({
          x: d.rx + R.x * tipSpan + F.x * tailBack,
          y: d.ry + R.y * tipSpan + F.y * tailBack,
          z: d.rz + R.z * tipSpan + F.z * tailBack,
        });
        const maxTrail = 38;
        if (wingTrailLeft.current.length > maxTrail) wingTrailLeft.current.shift();
        if (wingTrailRight.current.length > maxTrail) wingTrailRight.current.shift();
      }
    } else {
      // ================================================================
      // QUADCOPTER FLIGHT MODEL (Racer / Heavy Cargo)
      // ================================================================
      airspeedRef.current = 0;
      isStallingRef.current = false;
      aoaDegRef.current = 0;

      // --- Gyroscope rate solvers & Autolevel triggers ---
      if (mode === 'ANGLE' || mode === 'ALTHOLD') {
        // In Angle/AltHold, stick controls target TILT angle (ArrowUp => nose down / -pitch to accelerate forward)
        const targetRoll = (targetRollSpeed / rollRate) * 0.65;
        const targetPitch = -(targetPitchSpeed / pitchRate) * 0.65;

        // PID scale factor to return to level
        d.roll += (targetRoll - d.roll) * dt * 8.5;
        d.pitch += (targetPitch - d.pitch) * dt * 8.5;
        d.yaw += targetYawSpeed * dt;
      } else {
        // ACRO mode: Direct stick rate rotation inputs (angular integration)
        d.roll += targetRollSpeed * dt;
        d.pitch -= targetPitchSpeed * dt;
        d.yaw += targetYawSpeed * dt;
      }

      // Altitude hold assist PID
      let hoverCorrection = 0;
      if (mode === 'ALTHOLD') {
        // Auto-compute throttle output holding current speed near zero
        const targetVy = 0;
        // Hover baseline thrust is gravity force (activeMass * grab) plus correction
        const gravityThrust = activeMass * env.gravity;
        // proportional vertical speed damper
        hoverCorrection = (targetVy - d.vy) * 20.0 + (gravityThrust);
        // Keep hoverCorrection inside rotor hardware ranges
        hoverCorrection = Math.max(0, Math.min(maxThrust, hoverCorrection));
      }

      // Calculate individual active throttle forces for dynamic sound humming
      const baseThrustVal = mode === 'ALTHOLD' ? (hoverCorrection / maxThrust) : d.throttle;
      d.activeMotorV = [
        Math.max(0.02, Math.min(1.0, baseThrustVal + d.pitch * 0.15 - d.roll * 0.15)), // Front Left
        Math.max(0.02, Math.min(1.0, baseThrustVal + d.pitch * 0.15 + d.roll * 0.15)), // Front Right
        Math.max(0.02, Math.min(1.0, baseThrustVal - d.pitch * 0.15 - d.roll * 0.15)), // Back Left
        Math.max(0.02, Math.min(1.0, baseThrustVal - d.pitch * 0.15 + d.roll * 0.15)), // Back Right
      ];

      // --- Propellor Thrust Matrix Equations ---
      // Total thrust pushing out along local normal vector of the body frame
      const appliedThrustForce = mode === 'ALTHOLD' ? hoverCorrection : (d.throttle * maxThrust);

      // Thrust Direction rotators (Local vertical Z/Y rotated by yaw, pitch, and roll)
      const sinY = Math.sin(d.yaw), cosY = Math.cos(d.yaw);
      const sinP = Math.sin(-d.pitch), cosP = Math.cos(d.pitch);
      const sinR = Math.sin(d.roll), cosR = Math.cos(d.roll);

      // Direction vector pointing normal (straight up) from drone's flat arms
      const thrustX = sinR * cosY + cosR * sinP * sinY;
      const thrustY = cosR * cosP;
      const thrustZ = sinR * sinY - cosR * sinP * cosY;

      // Linear components
      let forceX = -appliedThrustForce * thrustX;
      let forceY = appliedThrustForce * thrustY;
      let forceZ = -appliedThrustForce * thrustZ;

      // Air drag resistance (quadratic damping)
      const dragCoeff = dronePreset === 'racer' ? 0.045 : 0.11;
      forceX -= d.vx * Math.abs(d.vx) * dragCoeff;
      forceY -= d.vy * Math.abs(d.vy) * dragCoeff;
      forceZ -= d.vz * Math.abs(d.vz) * dragCoeff;

      // --- Weather Wind vectors simulation ---
      const windForceMag = env.windSpeed * (dronePreset === 'racer' ? 0.08 : 0.15);
      const windForceX = Math.cos(windRad) * windForceMag;
      const windForceZ = Math.sin(windRad) * windForceMag;

      forceX += windForceX * windVolatility;
      forceZ += windForceZ * windVolatility;

      // Gravity pull downward
      forceY -= activeMass * env.gravity;

      // Accelerations (F = m a)
      const ax = forceX / activeMass;
      const ay = forceY / activeMass;
      const az = forceZ / activeMass;

      // Integrate linear velocities
      d.vx += ax * dt;
      d.vy += ay * dt;
      d.vz += az * dt;

      // Integrate spatial positions
      d.rx += d.vx * dt;
      d.ry += d.vy * dt;
      d.rz += d.vz * dt;
    }

    // --- Active Cargo winching mechanics (Spring dynamics) ---
    const cargo = levelCargo.current;
    if (cargo.isAttached) {
      // Rope anchor is centered right beneath drone body
      const ropeLengthMax = 10; // 10m cable link
      const rdx = cargo.position.x - d.rx;
      const rdy = cargo.position.y - d.ry;
      const rdz = cargo.position.z - d.rz;
      const ropeDist = Math.sqrt(rdx * rdx + rdy * rdy + rdz * rdz);

      // If cable is fully tensioned/stretched out
      if (ropeDist > ropeLengthMax) {
        // Simple spring elastic and tension calculations
        const stretchAmount = ropeDist - ropeLengthMax;
        const tensionK = 450.0; // tight stiff spring tether
        const txForce = (rdx / ropeDist) * stretchAmount * tensionK;
        const tyForce = (rdy / ropeDist) * stretchAmount * tensionK;
        const tzForce = (rdz / ropeDist) * stretchAmount * tensionK;

        // Apply corrective pulled speed back on the heavy crate
        cargo.velocity.x += (-txForce / cargo.weight) * dt;
        cargo.velocity.y += (-tyForce / cargo.weight) * dt - env.gravity * dt;
        cargo.velocity.z += (-tzForce / cargo.weight) * dt;

        // Apply drag on container
        cargo.velocity.x -= cargo.velocity.x * 0.12 * dt;
        cargo.velocity.y -= cargo.velocity.y * 0.12 * dt;
        cargo.velocity.z -= cargo.velocity.z * 0.12 * dt;
      } else {
        // Crate is hanging loose, falls down in free air gravity
        cargo.velocity.y -= env.gravity * dt;
        // Drag in free air
        cargo.velocity.x -= cargo.velocity.x * 2.0 * dt;
        cargo.velocity.z -= cargo.velocity.z * 2.0 * dt;
      }

      // Hook integration
      cargo.position.x += cargo.velocity.x * dt;
      cargo.position.y += cargo.velocity.y * dt;
      cargo.position.z += cargo.velocity.z * dt;

      // Elastic pull restricts crate from dipping into the deep core floor
      // Collide package with floor
      if (cargo.position.y < 0.6) {
        cargo.position.y = 0.6;
        cargo.velocity.y = 0;
        cargo.velocity.x *= 0.1; // ground friction absorption
        cargo.velocity.z *= 0.1;
      }

      // Check for cargo delivery on detector landing platform
      // Landing pad is centered at (x: -30, y: 0, z: 20) with 6m radius detector zone
      const dropZoneX = -30, dropZoneZ = 20;
      const distToDropPad = Math.sqrt(Math.pow(cargo.position.x - dropZoneX, 2) + Math.pow(cargo.position.z - dropZoneZ, 2));
      if (distToDropPad < 5.0 && cargo.position.y <= 0.8 && !cargo.isDelivered) {
        cargo.isDelivered = true;
        cargo.isAttached = false;
        setWinchStatus('IDLE');
        scores.current += 1500;
        droneAudio.playGatePass();
        onMissionStatusUpdate('CARGO SECURELY DELIVERED! MISSION COMPLETED!', true, scores.current);
      }
    }

    // --- Forgiving Ground Collision with Subtle Impact Shake ---
    if (d.ry < 0.25) {
      const impactV = Math.abs(d.vy);
      d.ry = 0.25;

      // Record hardest sink rate during runway landing rollout
      if (currentMissionId === 'RUNWAY' && runwayPhaseRef.current === 'LANDING' && impactV > maxSinkOnTouchdownRef.current) {
        maxSinkOnTouchdownRef.current = impactV;
      }

      if (impactV > 1.8) {
        const shakeAmt = Math.min(1.0, impactV / 11.0);
        screenShakeRef.current = Math.max(screenShakeRef.current, shakeAmt);
        droneAudio.playTouchdown(shakeAmt);
      }

      // Cushion bounce on hard drops, otherwise settle onto wheels/skids
      d.vy = impactV > 4.6 ? impactV * 0.24 : 0;

      // On asphalt runway, fixed-wing rolls smoothly with low friction; grass slows faster
      const onRunway = Math.abs(d.rx) <= 7.2 && d.rz >= -46 && d.rz <= 96;
      const friction = isFW
        ? (onRunway ? 0.992 : 0.965)
        : (onRunway ? 0.88 : 0.82);

      d.vx *= friction;
      d.vz *= friction;
      // Gently level pitch and roll when touching down
      d.pitch += (0 - d.pitch) * Math.min(1, dt * 6.5);
      d.roll += (0 - d.roll) * Math.min(1, dt * 7.5);
    }

    // Sky ceiling limit
    if (d.ry > 120) {
      d.ry = 120;
      d.vy = -1.0;
    }

    // Boundary perimeter outer ring fence (1.2km x 1.2km flying area)
    const mapBounds = 600;
    if (Math.abs(d.rx) > mapBounds || Math.abs(d.rz) > mapBounds) {
      triggerDroneCrash('SIGNAL LOST / OUT OF ARENA BOUNDS');
    }

    // --- Active Level Scoring tests (Gates Pass test) ---
    if (currentMissionId === 'RACING') {
      const activeGateIdx = levelGates.current.findIndex(g => g.active);
      if (activeGateIdx !== -1) {
        const activeGate = levelGates.current[activeGateIdx];
        const gdx = d.rx - activeGate.position.x;
        const gdy = d.ry - activeGate.position.y;
        const gdz = d.rz - activeGate.position.z;
        const distGate = Math.sqrt(gdx*gdx + gdy*gdy + gdz*gdz);

        // Within target ring radius?
        if (distGate < activeGate.radius) {
          activeGate.passed = true;
          activeGate.active = false;
          scores.current += 500;
          gatesPassedCount.current += 1;
          droneAudio.playGatePass();

          const nextGateIdx = activeGateIdx + 1;
          if (nextGateIdx < levelGates.current.length) {
            levelGates.current[nextGateIdx].active = true;
            onMissionStatusUpdate(`GATE ${nextGateIdx + 1}/6 COMPLETED! HEAD FOR NEXT GATE`, false, scores.current);
          } else {
            // Completed all rings!
            onMissionStatusUpdate('ALL RACING RINGS COMPLETED IN GOLD TIME!', true, scores.current);
          }
        }
      }
    }

    // --- Runway Takeoff & Landing Mission progression ---
    if (currentMissionId === 'RUNWAY') {
      const groundSpeed = Math.hypot(d.vx, d.vz);
      if (runwayPhaseRef.current === 'TAKEOFF') {
        const depDist = Math.hypot(d.rx - 0, d.ry - 13, d.rz - 88);
        if (depDist < 12.5) {
          runwayPhaseRef.current = 'APPROACH';
          scores.current += 400;
          droneAudio.playGatePass();
          onMissionStatusUpdate('DEPARTURE CLEARED! BANK AROUND TO FINAL APPROACH HOOP', false, scores.current);
        }
      } else if (runwayPhaseRef.current === 'APPROACH') {
        const appDist = Math.hypot(d.rx - 0, d.ry - 11, d.rz - (-85));
        if (appDist < 14.5) {
          runwayPhaseRef.current = 'LANDING';
          maxSinkOnTouchdownRef.current = 0;
          scores.current += 500;
          droneAudio.playGatePass();
          onMissionStatusUpdate('ON FINAL! TOUCH DOWN ON RUNWAY 36 AND ROLL TO A STOP', false, scores.current);
        }
      } else if (runwayPhaseRef.current === 'LANDING') {
        const onRunway = Math.abs(d.rx) <= 7.0 && d.rz >= -45 && d.rz <= 95;
        if (onRunway && d.ry < 0.7 && groundSpeed < 4.5 && d.throttle < 0.2) {
          runwayPhaseRef.current = 'DONE';
          const smoothnessBonus = Math.max(200, Math.round(1100 - maxSinkOnTouchdownRef.current * 140));
          scores.current += smoothnessBonus;
          droneAudio.playGatePass();
          onMissionStatusUpdate(`SMOOTH LANDING! BONUS +${smoothnessBonus} PTS — MISSION COMPLETE!`, true, scores.current);
        }
      }
    }

    // --- Obstacles Collision tests (giant spinning windmills) ---
    const windmills = [
      { x: -15, z: 45 },
      { x: 30, z: -10 },
      { x: -30, z: -30 },
    ];
    windmillAngles.current = windmillAngles.current.map((ang) => (ang + dt * 0.4) % (Math.PI * 2));

    windmills.forEach((w, idx) => {
      // Pillar collision (radius 1.5m, height 25m)
      const dxP = d.rx - w.x;
      const dzP = d.rz - w.z;
      const distP = Math.sqrt(dxP*dxP + dzP*dzP);

      if (distP < 2.0 && d.ry < 25.0) {
        triggerDroneCrash('COLLISION WITH WIND TURBINE PILLAR');
      }

      // Spinning rotor blade blade boundary tests (drawn at rotor disk Y=25m)
      const spinningY = 25.0;
      if (Math.abs(d.ry - spinningY) < 3.0 && distP < 14.0) {
        // Inside blade sweep radius!
        // Calculate angular coordinate
        const droneAngle = Math.atan2(d.rz - w.z, d.rx - w.x);
        const baseSweepAngle = windmillAngles.current[idx];

        // test proximity to any of 3 thin blades separated by 120 deg
        for (let b = 0; b < 3; b++) {
          const bladeAngle = baseSweepAngle + (b * Math.PI * 2) / 3;
          let diffAngle = Math.abs(droneAngle - bladeAngle) % (Math.PI * 2);
          if (diffAngle > Math.PI) diffAngle = Math.PI * 2 - diffAngle;

          if (diffAngle < 0.12 && distP > 1.8) {
            triggerDroneCrash('ROTOR STRUCK BY WIND TURBINE BLADE');
          }
        }
      }
    });

    // Update synthetic sound pitch dynamically
    const droneSpeed = Math.sqrt(d.vx*d.vx + d.vy*d.vy + d.vz*d.vz);
    droneAudio.update(d.throttle, d.activeMotorV, droneSpeed, isFW);

    // --- Record flight telemetry data frame inside FDR buffer ---
    if (!isReplayModeRef.current) {
      const activeFrameGates = levelGates.current.map(g => ({
        id: g.id,
        passed: g.passed,
        active: g.active
      }));

      const activeFrame: RecordedFrame = {
        rx: d.rx,
        ry: d.ry,
        rz: d.rz,
        vx: d.vx,
        vy: d.vy,
        vz: d.vz,
        pitch: d.pitch,
        roll: d.roll,
        yaw: d.yaw,
        dpitch: d.dpitch,
        droll: d.droll,
        dyaw: d.dyaw,
        throttle: d.throttle,
        battery: d.battery,
        voltage: d.voltage,
        tempC: d.tempC,
        activeMotorV: [...d.activeMotorV] as [number, number, number, number],

        cargoX: levelCargo.current.position.x,
        cargoY: levelCargo.current.position.y,
        cargoZ: levelCargo.current.position.z,
        cargoVx: levelCargo.current.velocity.x,
        cargoVy: levelCargo.current.velocity.y,
        cargoVz: levelCargo.current.velocity.z,
        cargoAttached: levelCargo.current.isAttached,
        cargoDelivered: levelCargo.current.isDelivered,

        winchStatus: winchStatus,
        gates: activeFrameGates,
        gatesPassedCount: gatesPassedCount.current,
        score: scores.current,
        timeElapsed: timeElapsed.current,
        activeMissionId: currentMissionId
      };

      activeSessionFrames.current.push(activeFrame);
    }
  };

  const triggerDroneCrash = (reasonText: string) => {
    activeCrash.current = true;
    crashAnimationTimer.current = 0;
    crashPos.current = { x: droneState.current.rx, y: droneState.current.ry, z: droneState.current.rz };

    droneAudio.playCrash();
    droneAudio.toggleBatteryBeep(false);
    onMissionStatusUpdate(`CRASH: ${reasonText}! RECALIBRATING DRONE GYRO...`, false, 0);
  };

  // Scene drawing algorithm
  const drawScene = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const width = canvas.width;
    const height = canvas.height;

    const eyes: Array<'left' | 'right' | 'full'> = isVrMode ? ['left', 'right'] : ['full'];

    for (const eye of eyes) {
      ctx.save();
      
      // Eye-specific Clipping
      ctx.beginPath();
      if (eye === 'left') {
        ctx.rect(0, 0, width / 2, height);
      } else if (eye === 'right') {
        ctx.rect(width / 2, 0, width / 2, height);
      } else {
        ctx.rect(0, 0, width, height);
      }
      ctx.clip();

      // Clear with selected Time of Day sky dome gradient
      let timeColorStart = '#060a14';
      let timeColorMid = '#0f1c2e';
      let timeColorEnd = '#1c2b3a';
      let horizonFogColor = 'rgba(20, 32, 48, 0.55)';
      let groundBaseColor = '#0c1614';

      if (environment.timeOfDay === 'DAY') {
        timeColorStart = '#1b5f9e';
        timeColorMid = '#4fa1db';
        timeColorEnd = '#bfe3f7';
        horizonFogColor = 'rgba(198, 228, 246, 0.58)';
        groundBaseColor = '#2d4a36';
      } else if (environment.timeOfDay === 'SUNSET') {
        timeColorStart = '#241b48';
        timeColorMid = '#7d3a62';
        timeColorEnd = '#e07a3d';
        horizonFogColor = 'rgba(224, 126, 70, 0.45)';
        groundBaseColor = '#2b2421';
      }

      const skyGrad = ctx.createLinearGradient(0, 0, 0, height);
      skyGrad.addColorStop(0, timeColorStart);
      skyGrad.addColorStop(0.45, timeColorMid);
      skyGrad.addColorStop(0.65, timeColorEnd);
      skyGrad.addColorStop(1, groundBaseColor);
      ctx.fillStyle = skyGrad;
      ctx.fillRect(0, 0, width, height);

      // Camera mathematics variables depending on view selection
      const d = droneState.current;
      let camX = d.rx;
      let camY = d.ry;
      let camZ = d.rz;
      let yaw = d.yaw;
      let pitch = d.pitch;
      let roll = d.roll;

      if (cameraView === 'CHASE') {
        // In chase pursuit camera mode: position camera back and slightly above behind aircraft heading
        const camDistLimit = dronePreset === 'fixedwing' ? 11.5 : 9.0;
        const camHeightAbove = dronePreset === 'fixedwing' ? 3.2 : 3.0;

        // Forward horizontal heading matching project3D is (-sin(yaw), cos(yaw)), so back is (+sin(yaw), -cos(yaw))
        const backX = Math.sin(d.yaw) * camDistLimit;
        const backZ = -Math.cos(d.yaw) * camDistLimit;

        camX = d.rx + backX;
        camY = d.ry + camHeightAbove;
        camZ = d.rz + backZ;

        // Soft damping camera angles looking slightly down toward drone position
        yaw = d.yaw;
        pitch = -0.18;
        roll = d.roll * (dronePreset === 'fixedwing' ? 0.35 : 0.4);
      } else if (cameraView === 'SPECTATOR') {
        // High static tripod tracker stationed slightly to the side of the launch area
        camX = 20;
        camY = 12;
        camZ = 20;

        // Vector pointing from spectator camera position to the drone
        const dx = d.rx - camX;
        const dy = d.ry - camY;
        const dz = d.rz - camZ;

        // Calculate yaw and pitch angles matching project3D looking towards the drone
        yaw = -Math.atan2(dx, dz);
        const dist2D = Math.sqrt(dx * dx + dz * dz);
        pitch = Math.atan2(dy, dist2D);
        roll = 0; // maintain horizon level
      } else if (cameraView === 'ORBIT') {
        // Orbiting camera slowly rotating around the drone
        const orbitTime = performance.now() / 3000; // time-based angle
        const orbitRadius = dronePreset === 'fixedwing' ? 11.0 : 9.0;
        
        camX = d.rx + Math.sin(orbitTime) * orbitRadius;
        camY = d.ry + 3.0;
        camZ = d.rz + Math.cos(orbitTime) * orbitRadius;

        // Vector pointing from orbit camera position to the drone
        const dx = d.rx - camX;
        const dy = d.ry - camY;
        const dz = d.rz - camZ;

        // Calculate yaw and pitch angles matching project3D looking towards the drone
        yaw = -Math.atan2(dx, dz);
        const dist2D = Math.sqrt(dx * dx + dz * dz);
        pitch = Math.atan2(dy, dist2D);
        roll = 0; // level look
      }

      // -------------------------------------------------------------
      // Stereoscopic IPD physical translation offset
      // -------------------------------------------------------------
      if (eye !== 'full') {
        const ipdMultiplier = 0.35; // optimal interpupillary separation
        const shiftDir = eye === 'left' ? -1 : 1;
        
        // Offset perpendicular to horizontal yaw direction
        const ox = Math.cos(yaw) * ipdMultiplier * shiftDir;
        const oz = -Math.sin(yaw) * ipdMultiplier * shiftDir;
        camX += ox;
        camZ += oz;
      }

      // 3D vector math projector function
      const project3D = (x: number, y: number, z: number) => {
        const dx = x - camX;
        const dy = y - camY;
        const dz = z - camZ;

        // Rotate around active camera Yaw (Y axis)
        const cY = Math.cos(-yaw), sY = Math.sin(-yaw);
        const rx1 = dx * cY - dz * sY;
        const rz1 = dx * sY + dz * cY;

        // Rotate around Camera pitch tilt (X axis; +pitch = nose up, matching getAircraftBasis)
        const cP = Math.cos(pitch), sP = Math.sin(pitch);
        const ry2 = dy * cP - rz1 * sP;
        const rz2 = dy * sP + rz1 * cP;

        // Rotate around Camera roll tilt (Z axis)
        const cR = Math.cos(-roll), sR = Math.sin(-roll);
        const rx3 = rx1 * cR - ry2 * sR;
        const ry3 = rx1 * sR + ry2 * cR;

        return {
          x: rx3,
          y: ry3,
          z: rz2, // positive is ahead
        };
      };

      // Mapping 2D projected coordinate into 2D canvas pixels
      const getScreenCoord = (proj: { x: number; y: number; z: number }) => {
        const fv = eye !== 'full' ? 240 : 400; // slightly wider lens/field of view for VR projection
        
        let cx = width / 2;
        if (eye === 'left') {
          cx = width / 4;
        } else if (eye === 'right') {
          cx = width * 3 / 4;
        }
        const cy = height / 2;

        return {
          x: cx + (proj.x * fv) / proj.z,
          y: cy - (proj.y * fv) / proj.z, // canvas inverted vertical axis
          scale: fv / proj.z,
        };
      };

      // Subtle camera shake offset on forgiving ground bumps
      if (screenShakeRef.current > 0.01) {
        const mag = screenShakeRef.current * 9;
        ctx.translate(
          (Math.sin(performance.now() * 0.09) + (Math.random() - 0.5)) * mag * 0.6,
          (Math.cos(performance.now() * 0.11) + (Math.random() - 0.5)) * mag * 0.6
        );
      }

      // Near-plane polygon clipper so large ground/runway quads never warp when passing overhead
      const clipAndFillPoly3D = (
        pts: Array<[number, number, number]>,
        fillStyle: string,
        strokeStyle?: string,
        lineWidth = 1
      ) => {
        const nearZ = 0.45;
        const camPts = pts.map(([x, y, z]) => project3D(x, y, z));
        const clipped: Array<{ x: number; y: number; z: number }> = [];

        for (let i = 0; i < camPts.length; i++) {
          const cur = camPts[i];
          const prev = camPts[(i + camPts.length - 1) % camPts.length];
          const curIn = cur.z >= nearZ;
          const prevIn = prev.z >= nearZ;

          if (curIn) {
            if (!prevIn) {
              const t = (nearZ - prev.z) / (cur.z - prev.z);
              clipped.push({
                x: prev.x + (cur.x - prev.x) * t,
                y: prev.y + (cur.y - prev.y) * t,
                z: nearZ,
              });
            }
            clipped.push(cur);
          } else if (prevIn) {
            const t = (nearZ - prev.z) / (cur.z - prev.z);
            clipped.push({
              x: prev.x + (cur.x - prev.x) * t,
              y: prev.y + (cur.y - prev.y) * t,
              z: nearZ,
            });
          }
        }

        if (clipped.length < 3) return;
        const scr = clipped.map((p) => getScreenCoord(p));
        ctx.beginPath();
        ctx.moveTo(scr[0].x, scr[0].y);
        for (let i = 1; i < scr.length; i++) {
          ctx.lineTo(scr[i].x, scr[i].y);
        }
        ctx.closePath();
        ctx.fillStyle = fillStyle;
        ctx.fill();
        if (strokeStyle) {
          ctx.strokeStyle = strokeStyle;
          ctx.lineWidth = lineWidth;
          ctx.stroke();
        }
      };

      // --- 1. Celestial bodies (Stars / Moon / Sun with atmospheric glow) ---
      const nowSec = performance.now() * 0.001;
      if (environment.timeOfDay === 'NIGHT') {
        starsRef.current.forEach((st) => {
          const sx = camX + Math.sin(st.az) * Math.cos(st.el) * 860;
          const sy = camY + Math.sin(st.el) * 860;
          const sz = camZ + Math.cos(st.az) * Math.cos(st.el) * 860;
          const p = project3D(sx, sy, sz);
          if (p.z > 1) {
            const sc = getScreenCoord(p);
            const twinkle = 0.5 + 0.5 * Math.sin(nowSec * 2.2 + st.phase);
            ctx.fillStyle = `rgba(226, 232, 240, ${0.35 + twinkle * 0.55})`;
            ctx.fillRect(sc.x, sc.y, st.size, st.size);
          }
        });
      }

      const sunEl = environment.timeOfDay === 'DAY' ? 0.52 : environment.timeOfDay === 'SUNSET' ? 0.14 : 0.36;
      const sunAz = environment.timeOfDay === 'NIGHT' ? 0.55 : -0.35;
      const celP = project3D(
        camX + Math.sin(sunAz) * Math.cos(sunEl) * 820,
        camY + Math.sin(sunEl) * 820,
        camZ + Math.cos(sunAz) * Math.cos(sunEl) * 820
      );
      if (celP.z > 1) {
        const celS = getScreenCoord(celP);
        const haloR = environment.timeOfDay === 'SUNSET' ? 95 : environment.timeOfDay === 'DAY' ? 75 : 44;
        const grad = ctx.createRadialGradient(celS.x, celS.y, 4, celS.x, celS.y, haloR);
        if (environment.timeOfDay === 'DAY') {
          grad.addColorStop(0, 'rgba(255, 250, 220, 0.98)');
          grad.addColorStop(0.28, 'rgba(255, 238, 175, 0.55)');
          grad.addColorStop(1, 'rgba(255, 238, 175, 0)');
        } else if (environment.timeOfDay === 'SUNSET') {
          grad.addColorStop(0, 'rgba(255, 225, 165, 0.95)');
          grad.addColorStop(0.32, 'rgba(251, 146, 60, 0.55)');
          grad.addColorStop(1, 'rgba(249, 115, 22, 0)');
        } else {
          grad.addColorStop(0, 'rgba(226, 232, 240, 0.9)');
          grad.addColorStop(0.35, 'rgba(148, 163, 184, 0.35)');
          grad.addColorStop(1, 'rgba(148, 163, 184, 0)');
        }
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(celS.x, celS.y, haloR, 0, Math.PI * 2);
        ctx.fill();
      }

      // --- 2. 360° Distant Mountain Ridge Silhouette ---
      const ridgeColor =
        environment.timeOfDay === 'DAY'
          ? 'rgba(54, 88, 108, 0.55)'
          : environment.timeOfDay === 'SUNSET'
            ? 'rgba(68, 38, 66, 0.72)'
            : 'rgba(10, 18, 32, 0.85)';
      const ridge = mountainRidgeRef.current;
      const ridgeDist = 760;
      for (let i = 0; i < ridge.length; i++) {
        const a0 = ridge[i].ang;
        const a1 = ridge[(i + 1) % ridge.length].ang;
        const h0 = ridge[i].h;
        const h1 = ridge[(i + 1) % ridge.length].h;
        clipAndFillPoly3D(
          [
            [Math.cos(a0) * ridgeDist, 0, Math.sin(a0) * ridgeDist],
            [Math.cos(a0) * ridgeDist, h0, Math.sin(a0) * ridgeDist],
            [Math.cos(a1) * ridgeDist, h1, Math.sin(a1) * ridgeDist],
            [Math.cos(a1) * ridgeDist, 0, Math.sin(a1) * ridgeDist],
          ],
          ridgeColor
        );
      }

      // --- 3. Filled Ground Base Plane & Horizon Fog Band ---
      clipAndFillPoly3D(
        [[-720, -0.02, -720], [720, -0.02, -720], [720, -0.02, 720], [-720, -0.02, 720]],
        groundBaseColor
      );

      // Subtle horizon atmospheric haze
      const fogY = height * 0.5 + pitch * 360;
      const fogBandH = 70 + environment.fogDensity * 90;
      const fogGrad = ctx.createLinearGradient(0, fogY - fogBandH, 0, fogY + fogBandH * 0.6);
      fogGrad.addColorStop(0, 'rgba(0,0,0,0)');
      fogGrad.addColorStop(0.55, horizonFogColor);
      fogGrad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = fogGrad;
      ctx.fillRect(0, Math.max(0, fogY - fogBandH), width, fogBandH * 1.6);

      // --- 4. 3D Drifting Cloud Layer ---
      const cloudFill =
        environment.timeOfDay === 'DAY'
          ? 'rgba(255, 255, 255, 0.55)'
          : environment.timeOfDay === 'SUNSET'
            ? 'rgba(255, 198, 165, 0.36)'
            : 'rgba(148, 163, 184, 0.14)';
      cloudsRef.current.forEach((cloud) => {
        cloud.puffs.forEach((pf) => {
          const p = project3D(
            cloud.x + pf.dx * cloud.scale,
            cloud.y + pf.dy * cloud.scale,
            cloud.z + pf.dz * cloud.scale
          );
          if (p.z > 2 && p.z < 720) {
            const sc = getScreenCoord(p);
            const r = Math.min(120, pf.r * cloud.scale * sc.scale);
            if (r > 2) {
              ctx.beginPath();
              ctx.ellipse(sc.x, sc.y, r * 1.35, r * 0.7, 0, 0, Math.PI * 2);
              ctx.fillStyle = cloudFill;
              ctx.fill();
            }
          }
        });
      });

      // --- 5. Ground 3D Grid Plane (crisp spatial speed reference across 1.2km valley) ---
      const gridStart = -600;
      const gridEnd = 600;
      const gridSpacing = 30;

      ctx.strokeStyle =
        environment.timeOfDay === 'NIGHT'
          ? 'rgba(0, 255, 200, 0.11)'
          : environment.timeOfDay === 'DAY'
            ? 'rgba(255, 255, 255, 0.14)'
            : 'rgba(255, 230, 200, 0.12)';
      ctx.lineWidth = 1;

      for (let xLim = gridStart; xLim <= gridEnd; xLim += gridSpacing) {
        ctx.beginPath();
        let first = true;
        for (let zLim = gridStart; zLim <= gridEnd; zLim += 40) {
          const p = project3D(xLim, 0, zLim);
          if (p.z > 0.5) {
            const sc = getScreenCoord(p);
            if (first) {
              ctx.moveTo(sc.x, sc.y);
              first = false;
            } else {
              ctx.lineTo(sc.x, sc.y);
            }
          }
        }
        ctx.stroke();
      }

      for (let zLim = gridStart; zLim <= gridEnd; zLim += gridSpacing) {
        ctx.beginPath();
        let first = true;
        for (let xLim = gridStart; xLim <= gridEnd; xLim += 40) {
          const p = project3D(xLim, 0, zLim);
          if (p.z > 0.5) {
            const sc = getScreenCoord(p);
            if (first) {
              ctx.moveTo(sc.x, sc.y);
              first = false;
            } else {
              ctx.lineTo(sc.x, sc.y);
            }
          }
        }
        ctx.stroke();
      }

      // --- 6. 3D Asphalt Runway Strip (Takeoff & Landing Zone) ---
      // Airfield grass shoulder
      clipAndFillPoly3D(
        [[-14, 0.01, -52], [14, 0.01, -52], [14, 0.01, 102], [-14, 0.01, 102]],
        environment.timeOfDay === 'DAY' ? 'rgba(56, 98, 62, 0.85)' : environment.timeOfDay === 'SUNSET' ? 'rgba(54, 52, 42, 0.8)' : 'rgba(14, 28, 24, 0.85)'
      );
      // Main asphalt deck (x in [-7, 7], z in [-45, 95])
      clipAndFillPoly3D(
        [[-7, 0.02, -45], [7, 0.02, -45], [7, 0.02, 95], [-7, 0.02, 95]],
        environment.timeOfDay === 'DAY' ? '#2c343d' : '#181e26',
        'rgba(226, 232, 240, 0.45)',
        1.2
      );
      // Crisp white side edge lines
      clipAndFillPoly3D([[-6.4, 0.03, -44.5], [-6.0, 0.03, -44.5], [-6.0, 0.03, 94.5], [-6.4, 0.03, 94.5]], 'rgba(241, 245, 249, 0.72)');
      clipAndFillPoly3D([[6.0, 0.03, -44.5], [6.4, 0.03, -44.5], [6.4, 0.03, 94.5], [6.0, 0.03, 94.5]], 'rgba(241, 245, 249, 0.72)');
      // Threshold "piano key" stripes at both ends
      for (const tz of [-42, 90]) {
        for (let k = -5; k <= 5; k += 2) {
          clipAndFillPoly3D(
            [[k - 0.5, 0.035, tz], [k + 0.5, 0.035, tz], [k + 0.5, 0.035, tz + 3.2], [k - 0.5, 0.035, tz + 3.2]],
            'rgba(248, 250, 252, 0.8)'
          );
        }
      }
      // Dashed centerline
      for (let cz = -33; cz < 84; cz += 9.5) {
        clipAndFillPoly3D(
          [[-0.22, 0.035, cz], [0.22, 0.035, cz], [0.22, 0.035, cz + 4.5], [-0.22, 0.035, cz + 4.5]],
          'rgba(250, 204, 21, 0.82)'
        );
      }
      // Touchdown zone aiming blocks
      for (const zMark of [-25, 72]) {
        clipAndFillPoly3D([[-3.8, 0.035, zMark], [-2.1, 0.035, zMark], [-2.1, 0.035, zMark + 5], [-3.8, 0.035, zMark + 5]], 'rgba(248, 250, 252, 0.72)');
        clipAndFillPoly3D([[2.1, 0.035, zMark], [3.8, 0.035, zMark], [3.8, 0.035, zMark + 5], [2.1, 0.035, zMark + 5]], 'rgba(248, 250, 252, 0.72)');
      }

      // Runway number labels (36 / 18)
      const rwyNumS = project3D(0, 0.06, -34.5);
      if (rwyNumS.z > 0.6) {
        const sc = getScreenCoord(rwyNumS);
        ctx.font = `bold ${Math.max(8, 2.2 * sc.scale)}px monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(248, 250, 252, 0.78)';
        ctx.fillText('36', sc.x, sc.y);
      }
      const rwyNumN = project3D(0, 0.06, 84.5);
      if (rwyNumN.z > 0.6) {
        const sc = getScreenCoord(rwyNumN);
        ctx.font = `bold ${Math.max(8, 2.2 * sc.scale)}px monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(248, 250, 252, 0.78)';
        ctx.fillText('18', sc.x, sc.y);
      }

      // Glowing runway edge & threshold lights
      const lightGlowAlpha = environment.timeOfDay === 'DAY' ? 0.5 : 0.95;
      for (let lz = -45; lz <= 95; lz += 14) {
        const isEnd = lz === -45 || lz >= 81;
        const color = lz === -45 ? `rgba(16, 185, 129, ${lightGlowAlpha})` : isEnd ? `rgba(251, 191, 36, ${lightGlowAlpha})` : `rgba(254, 249, 195, ${lightGlowAlpha})`;
        for (const lx of [-7.6, 7.6]) {
          const lp = project3D(lx, 0.25, lz);
          if (lp.z > 0.5 && lp.z < 360) {
            const ls = getScreenCoord(lp);
            const r = Math.max(1.5, 0.35 * ls.scale);
            ctx.beginPath();
            ctx.arc(ls.x, ls.y, r * 2.2, 0, Math.PI * 2);
            ctx.fillStyle = color.replace(`${lightGlowAlpha})`, `${lightGlowAlpha * 0.28})`);
            ctx.fill();
            ctx.beginPath();
            ctx.arc(ls.x, ls.y, r, 0, Math.PI * 2);
            ctx.fillStyle = color;
            ctx.fill();
          }
        }
      }

      // PAPI glideslope lights beside south touchdown zone (-10.5, 0.3, -26)
      const distFromTDZ = Math.max(6, Math.abs(d.rz - (-25)));
      const approachAngle = Math.atan2(Math.max(0, d.ry), distFromTDZ); // radians
      for (let i = 0; i < 4; i++) {
        const thresholdAngle = 0.08 + i * 0.032; // ~4.5° to ~10°
        const isHigh = approachAngle > thresholdAngle;
        const pp = project3D(-10.5 - i * 1.1, 0.35, -26);
        if (pp.z > 0.6 && pp.z < 360) {
          const ps = getScreenCoord(pp);
          ctx.beginPath();
          ctx.arc(ps.x, ps.y, Math.max(2, 0.35 * ps.scale), 0, Math.PI * 2);
          ctx.fillStyle = isHigh ? '#f8fafc' : '#ef4444';
          ctx.fill();
        }
      }

      // --- 7. Animated Control Tower (x: 20, z: -10) ---
      const twBase = project3D(20, 0, -10);
      const twTop = project3D(20, 14, -10);
      if (twBase.z > 0.5 && twTop.z > 0.5) {
        const bS = getScreenCoord(twBase);
        const tS = getScreenCoord(twTop);
        // Shaft
        ctx.beginPath();
        ctx.moveTo(bS.x, bS.y);
        ctx.lineTo(tS.x, tS.y);
        ctx.strokeStyle = environment.timeOfDay === 'DAY' ? '#cbd5e1' : '#64748b';
        ctx.lineWidth = Math.max(4, 2.2 * tS.scale);
        ctx.stroke();
        // Observation cab
        const cabW = Math.max(8, 4.6 * tS.scale);
        const cabH = Math.max(5, 2.4 * tS.scale);
        ctx.fillStyle = '#0f172a';
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1.5;
        ctx.fillRect(tS.x - cabW / 2, tS.y - cabH, cabW, cabH);
        ctx.strokeRect(tS.x - cabW / 2, tS.y - cabH, cabW, cabH);
        // Glowing cab glass
        ctx.fillStyle = environment.timeOfDay === 'DAY' ? 'rgba(125, 211, 252, 0.6)' : 'rgba(253, 224, 71, 0.65)';
        ctx.fillRect(tS.x - cabW * 0.42, tS.y - cabH * 0.78, cabW * 0.84, cabH * 0.45);
        // Blinking red aviation beacon
        const blink = Math.sin(nowSec * 4.5) > 0;
        const antTip = project3D(20, 17.5, -10);
        if (antTip.z > 0.5) {
          const aS = getScreenCoord(antTip);
          ctx.beginPath();
          ctx.moveTo(tS.x, tS.y - cabH);
          ctx.lineTo(aS.x, aS.y);
          ctx.strokeStyle = '#94a3b8';
          ctx.lineWidth = 1;
          ctx.stroke();
          if (blink) {
            ctx.beginPath();
            ctx.arc(aS.x, aS.y, 3.2, 0, Math.PI * 2);
            ctx.fillStyle = '#ef4444';
            ctx.fill();
          }
        }
      }

      // --- 8. Dynamic Animated Windsock beside runway (-12, z: -18) ---
      const wsBase = project3D(-12, 0, -18);
      const wsTop = project3D(-12, 6.2, -18);
      if (wsBase.z > 0.5 && wsTop.z > 0.5) {
        const bS = getScreenCoord(wsBase);
        const tS = getScreenCoord(wsTop);
        ctx.beginPath();
        ctx.moveTo(bS.x, bS.y);
        ctx.lineTo(tS.x, tS.y);
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = Math.max(1.5, 0.35 * tS.scale);
        ctx.stroke();

        const wsRad = (environment.windDirection * Math.PI) / 180;
        const liftFactor = Math.min(1, environment.windSpeed / 12);
        const flutter = Math.sin(nowSec * (4 + environment.windSpeed * 0.5)) * 0.25 * liftFactor;
        const sockLen = 3.2;
        for (let seg = 0; seg < 4; seg++) {
          const t0 = seg / 4;
          const t1 = (seg + 1) / 4;
          const p0 = project3D(
            -12 + Math.cos(wsRad) * sockLen * t0 * (0.35 + 0.65 * liftFactor),
            6.2 - (1 - liftFactor) * 1.4 * t0 + flutter * t0,
            -18 + Math.sin(wsRad) * sockLen * t0 * (0.35 + 0.65 * liftFactor)
          );
          const p1 = project3D(
            -12 + Math.cos(wsRad) * sockLen * t1 * (0.35 + 0.65 * liftFactor),
            6.2 - (1 - liftFactor) * 1.4 * t1 + flutter * t1,
            -18 + Math.sin(wsRad) * sockLen * t1 * (0.35 + 0.65 * liftFactor)
          );
          if (p0.z > 0.5 && p1.z > 0.5) {
            const s0 = getScreenCoord(p0);
            const s1 = getScreenCoord(p1);
            ctx.beginPath();
            ctx.moveTo(s0.x, s0.y);
            ctx.lineTo(s1.x, s1.y);
            ctx.strokeStyle = seg % 2 === 0 ? '#f97316' : '#f8fafc';
            ctx.lineWidth = Math.max(2, (1.1 - seg * 0.16) * tS.scale);
            ctx.stroke();
          }
        }
      }

      // --- 9. Stylized 3D Pine Trees around the Airfield ---
      const trunkColor = environment.timeOfDay === 'DAY' ? '#5c4033' : '#2d201a';
      const foliageColor =
        environment.timeOfDay === 'DAY'
          ? 'rgba(34, 94, 58, 0.88)'
          : environment.timeOfDay === 'SUNSET'
            ? 'rgba(38, 62, 54, 0.85)'
            : 'rgba(15, 42, 36, 0.85)';
      treesRef.current.forEach((tr) => {
        const tb = project3D(tr.x, 0, tr.z);
        const tt = project3D(tr.x, tr.h, tr.z);
        if (tb.z > 1 && tb.z < 460 && tt.z > 1) {
          const bS = getScreenCoord(tb);
          const tS = getScreenCoord(tt);
          // Ground shadow under tree
          ctx.beginPath();
          ctx.ellipse(bS.x + 2, bS.y, Math.max(2, tr.r * 1.1 * bS.scale), Math.max(1, tr.r * 0.35 * bS.scale), 0, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(0, 0, 0, 0.25)';
          ctx.fill();
          // Trunk
          ctx.beginPath();
          ctx.moveTo(bS.x, bS.y);
          ctx.lineTo(tS.x, bS.y - (bS.y - tS.y) * 0.35);
          ctx.strokeStyle = trunkColor;
          ctx.lineWidth = Math.max(1.2, 0.5 * bS.scale);
          ctx.stroke();
          // Layered cone foliage
          const halfW = Math.max(3, tr.r * tS.scale);
          ctx.beginPath();
          ctx.moveTo(tS.x, tS.y);
          ctx.lineTo(bS.x - halfW, bS.y - (bS.y - tS.y) * 0.22);
          ctx.lineTo(bS.x + halfW, bS.y - (bS.y - tS.y) * 0.22);
          ctx.closePath();
          ctx.fillStyle = foliageColor;
          ctx.fill();
        }
      });

      // --- 10. Floating Wind-Streak Dust Particles ---
      if (environment.windSpeed > 0.3) {
        const wRad = (environment.windDirection * Math.PI) / 180;
        const streakLen = Math.min(2.2, 0.25 + environment.windSpeed * 0.12);
        ctx.strokeStyle =
          environment.timeOfDay === 'DAY'
            ? 'rgba(255, 255, 255, 0.22)'
            : 'rgba(0, 255, 204, 0.18)';
        ctx.lineWidth = 1;
        windDustRef.current.forEach((pt) => {
          const p0 = project3D(pt.x, pt.y, pt.z);
          const p1 = project3D(pt.x + Math.cos(wRad) * streakLen, pt.y, pt.z + Math.sin(wRad) * streakLen);
          if (p0.z > 1.2 && p1.z > 1.2) {
            const s0 = getScreenCoord(p0);
            const s1 = getScreenCoord(p1);
            ctx.beginPath();
            ctx.moveTo(s0.x, s0.y);
            ctx.lineTo(s1.x, s1.y);
            ctx.stroke();
          }
        });
      }

      // --- 11. Draw Core Launch Landing Pad (H symbol) ---
      const padP = project3D(0, 0.05, 0); // slightly offset off ground to prevent clip rendering
      if (padP.z > 0.4) {
        const padS = getScreenCoord(padP);
        const radPixels = 5.5 * padS.scale;

        ctx.beginPath();
        ctx.arc(padS.x, padS.y, radPixels, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(15, 23, 42, 0.35)';
        ctx.fill();
        ctx.strokeStyle = '#00ffcc';
        ctx.lineWidth = 2;
        ctx.stroke();

        ctx.font = `bold ${Math.max(10, 4.0 * padS.scale)}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#00ffcc';
        ctx.fillText('H', padS.x, padS.y);
      }

      // --- 12. Ground Contact Shadows (Aircraft & Cargo) ---
      if (d.ry > 0.15) {
        const shP = project3D(d.rx, 0.04, d.rz);
        if (shP.z > 0.4) {
          const shS = getScreenCoord(shP);
          const altFade = Math.max(0.08, 0.55 - d.ry * 0.012);
          const shSpread = (dronePreset === 'fixedwing' ? 2.6 : 1.5) * (1 + Math.min(1.8, d.ry * 0.025));
          const rxPx = Math.max(3, shSpread * shS.scale);
          ctx.beginPath();
          ctx.ellipse(shS.x, shS.y, rxPx, rxPx * 0.38, 0, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(0, 0, 0, ${altFade})`;
          ctx.fill();
        }
      }

      // --- 13. Runway Mission Checkpoints ---
      if (currentMissionId === 'RUNWAY') {
        const drawRunwayHoop = (x: number, y: number, z: number, radius: number, color: string, label: string) => {
          const gp = project3D(x, y, z);
          if (gp.z > 0.5) {
            const gs = getScreenCoord(gp);
            const rPix = Math.max(8, radius * gs.scale);
            ctx.beginPath();
            ctx.arc(gs.x, gs.y, rPix, 0, Math.PI * 2);
            ctx.strokeStyle = color;
            ctx.lineWidth = 3.5;
            ctx.stroke();

            ctx.font = 'bold 10px monospace';
            ctx.fillStyle = color;
            ctx.textAlign = 'center';
            ctx.fillText(label, gs.x, gs.y - rPix - 10);
          }
        };

        if (runwayPhaseRef.current === 'TAKEOFF') {
          drawRunwayHoop(0, 13, 88, 9.5, '#00ffcc', 'DEPARTURE GATE');
        } else if (runwayPhaseRef.current === 'APPROACH') {
          drawRunwayHoop(0, 11, -85, 11, '#f59e0b', 'FINAL APPROACH HOOP');
        } else if (runwayPhaseRef.current === 'LANDING') {
          const tdzP = project3D(0, 1.5, -20);
          if (tdzP.z > 0.5) {
            const tdzS = getScreenCoord(tdzP);
            ctx.font = 'bold 11px monospace';
            ctx.fillStyle = '#10b981';
            ctx.textAlign = 'center';
            ctx.fillText('▼ TOUCHDOWN ZONE · CUT THROTTLE', tdzS.x, tdzS.y - 16);
          }
        }
      }

    // --- Draw Target Drop Pad (For Cargo Mission) ---
    if (currentMissionId === 'CARGO') {
      const dropP = project3D(-30, 0.05, 20); // Pad position
      if (dropP.z > 0.4) {
        const dropS = getScreenCoord(dropP);
        const radPixels = 5.0 * dropS.scale;

        ctx.beginPath();
        ctx.arc(dropS.x, dropS.y, radPixels, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(234, 179, 8, 0.15)'; // glowing amber drop detector
        ctx.fill();
        ctx.strokeStyle = '#eab308';
        ctx.lineWidth = 1.5;
        ctx.stroke();

        ctx.font = `bold ${Math.max(10, 3 * dropS.scale)}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#eab308';
        ctx.fillText('DROP ZONE', dropS.x, dropS.y);
      }
    }

    // --- Draw Level Ring Gates (RACING mission) ---
    if (currentMissionId === 'RACING') {
      levelGates.current.forEach((gate) => {
        const gateP = project3D(gate.position.x, gate.position.y, gate.position.z);
        if (gateP.z > 0.5) {
          const gateS = getScreenCoord(gateP);
          const rPix = gate.radius * gateS.scale;

          // Outermost structural glow boundary
          ctx.beginPath();
          ctx.arc(gateS.x, gateS.y, rPix, 0, Math.PI * 2);
          ctx.lineWidth = gate.active ? 4.5 : 2.0;
          ctx.strokeStyle = gate.active 
            ? '#10b981' // Bright Emerald green for active ring
            : gate.passed 
              ? 'rgba(16, 185, 129, 0.25)' // Dim green for already passed ring
              : '#ef4444'; // Bright Red for inactive ring
          ctx.stroke();

          // Draw concentric inner ring guides to add space depth
          ctx.beginPath();
          ctx.arc(gateS.x, gateS.y, rPix * 0.7, 0, Math.PI * 2);
          ctx.strokeStyle = gate.active ? 'rgba(16, 185, 129, 0.45)' : 'rgba(239, 68, 68, 0.2)';
          ctx.lineWidth = 1.0;
          ctx.stroke();

          // Active target text indicator
          if (gate.active) {
            ctx.fillStyle = '#10b981';
            ctx.font = 'bold 10px monospace';
            ctx.textAlign = 'center';
            ctx.fillText('TARGET GATE', gateS.x, gateS.y - rPix - 10);
          }
        }
      });
    }

    // --- Draw Cargo container and hanging Winch Rope ---
    if (currentMissionId === 'CARGO') {
      const cargo = levelCargo.current;

      // 1. Draw direct magnetic cable if winch attached or deployed
      // Let's draw cable line from drone (camX, camY, camZ if FPV, or d.rx, d.ry, d.rz) to cargo position
      const cargoP = project3D(cargo.position.x, cargo.position.y, cargo.position.z);
      if (cargoP.z > 0.5) {
        const cargoS = getScreenCoord(cargoP);
        const cargoRadPix = 2.2 * cargoS.scale;

        // Draw package cube block
        ctx.fillStyle = cargo.isAttached ? '#eab308' : '#ca8a04';
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1;

        // Draw cubic look on 2D using nested scaling offset
        ctx.fillRect(cargoS.x - cargoRadPix, cargoS.y - cargoRadPix, cargoRadPix * 2, cargoRadPix * 2);
        ctx.strokeRect(cargoS.x - cargoRadPix, cargoS.y - cargoRadPix, cargoRadPix * 2, cargoRadPix * 2);

        // Clasp center hook text symbol
        ctx.fillStyle = '#0f172a';
        ctx.font = `bold ${Math.max(8, 1.2 * cargoS.scale)}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('📦', cargoS.x, cargoS.y);

        // 2. Draw rope tether wire
        if (cargo.isAttached) {
          const droneAnchorP = project3D(d.rx, d.ry - 0.2, d.rz);
          if (droneAnchorP.z > 0.4) {
            const droneS = getScreenCoord(droneAnchorP);
            ctx.beginPath();
            ctx.moveTo(droneS.x, droneS.y);
            ctx.lineTo(cargoS.x, cargoS.y);
            ctx.strokeStyle = '#a3a3a3';
            ctx.lineWidth = 2;
            ctx.setLineDash([2, 2]); // Dotted tether cable
            ctx.stroke();
            ctx.setLineDash([]); // Reset line dash
          }
        }
      }

      // Draw virtual guides / target range indicators when approaching the parcel
      if (!cargo.isAttached && !cargo.isDelivered) {
        const dx = d.rx - cargo.position.x;
        const dy = d.ry - cargo.position.y;
        const dz = d.rz - cargo.position.z;
        const groundDist = Math.sqrt(dx*dx + dz*dz);

        if (groundDist < 12) {
          const helperP = project3D(cargo.position.x, cargo.position.y + 1.2, cargo.position.z);
          if (helperP.z > 0.5) {
            const helperS = getScreenCoord(helperP);
            ctx.strokeStyle = groundDist < 3.5 ? '#10b981' : '#eab308';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.arc(helperS.x, helperS.y, 16 + Math.sin(performance.now() * 0.01) * 4, 0, Math.PI * 2);
            ctx.stroke();

            ctx.font = '10px monospace';
            ctx.fillStyle = '#ffffff';
            ctx.textAlign = 'center';
            if (groundDist < 3.5 && dy < 10 && dy > 1.5) {
              ctx.fillText('🚨 ALIGNED! PRESS SPACEBAR TO HOOK WINCH', helperS.x, helperS.y - 25);
            } else {
              ctx.fillText(`ALIGN CRATE: ${groundDist.toFixed(1)}m`, helperS.x, helperS.y - 25);
            }
          }
        }
      }
    }

    // --- Draw Giant Spinning Windmills obstacles ---
    const windmillPoints = [
      { x: -15, z: 45 },
      { x: 30, z: -10 },
      { x: -30, z: -30 },
    ];

    windmillPoints.forEach((w, idx) => {
      // Base pole rendering (x, 0, z) to (x, 25, z)
      const bottomP = project3D(w.x, 0, w.z);
      const topP = project3D(w.x, 25.0, w.z);

      if (bottomP.z > 0.5 && topP.z > 0.5) {
        const botS = getScreenCoord(bottomP);
        const topS = getScreenCoord(topP);

        // Draw pillar column
        ctx.beginPath();
        ctx.moveTo(botS.x, botS.y);
        ctx.lineTo(topS.x, topS.y);
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)'; // grey metal pillar
        ctx.lineWidth = Math.max(2, 1.2 * topS.scale);
        ctx.stroke();

        // Turbine generator hub sphere
        ctx.beginPath();
        ctx.arc(topS.x, topS.y, Math.max(3, 1.8 * topS.scale), 0, Math.PI * 2);
        ctx.fillStyle = '#e2e8f0';
        ctx.fill();

        // Three blades rotated by windmillAngle
        const rAng = windmillAngles.current[idx];
        const bladeRadius = 14.0;

        for (let b = 0; b < 3; b++) {
          const bladeAngCur = rAng + (b * Math.PI * 2) / 3;
          // Endpoint of blade in 3D (Z coordinates remain w.z, rotated in X/Y plane matching top position)
          const bEndX = w.x + Math.cos(bladeAngCur) * bladeRadius;
          const bEndY = 25.0 + Math.sin(bladeAngCur) * bladeRadius;

          const bladeEndP = project3D(bEndX, bEndY, w.z);
          if (bladeEndP.z > 0.5) {
            const bEndS = getScreenCoord(bladeEndP);

            ctx.beginPath();
            ctx.moveTo(topS.x, topS.y);
            ctx.lineTo(bEndS.x, bEndS.y);
            ctx.strokeStyle = '#f1f5f9';
            ctx.lineWidth = Math.max(1, 0.5 * topS.scale);
            ctx.stroke();

            // Tip warning indicator dot
            ctx.beginPath();
            ctx.arc(bEndS.x, bEndS.y, 2, 0, Math.PI * 2);
            ctx.fillStyle = '#ef4444';
            ctx.fill();
          }
        }
      }
    });

    // --- Draw Chase pursuit perspective drone / fixed-wing frame ---
    if (cameraView !== 'FPV') {
      if (dronePreset === 'fixedwing') {
        // 1. Draw wingtip vortex contrails behind the wingtips
        const drawTrail = (pts: Vector3[], colorBase: string) => {
          if (pts.length < 2) return;
          for (let i = 1; i < pts.length; i++) {
            const p0 = project3D(pts[i - 1].x, pts[i - 1].y, pts[i - 1].z);
            const p1 = project3D(pts[i].x, pts[i].y, pts[i].z);
            if (p0.z > 0.3 && p1.z > 0.3) {
              const s0 = getScreenCoord(p0);
              const s1 = getScreenCoord(p1);
              const alpha = (i / pts.length) * 0.45;
              ctx.beginPath();
              ctx.moveTo(s0.x, s0.y);
              ctx.lineTo(s1.x, s1.y);
              ctx.strokeStyle = `rgba(${colorBase}, ${alpha})`;
              ctx.lineWidth = Math.max(1, (i / pts.length) * 2.2);
              ctx.stroke();
            }
          }
        };
        drawTrail(wingTrailLeft.current, '239, 68, 68');
        drawTrail(wingTrailRight.current, '16, 185, 129');

        // 2. Transform local aircraft coordinates into 3D world space and project
        const { F, R, U } = getAircraftBasis(d.pitch, d.roll, d.yaw);
        const toScreen = (lx: number, ly: number, lz: number) => {
          const wx = d.rx + R.x * lx + U.x * ly + F.x * lz;
          const wy = d.ry + R.y * lx + U.y * ly + F.y * lz;
          const wz = d.rz + R.z * lx + U.z * ly + F.z * lz;
          const p = project3D(wx, wy, wz);
          if (p.z <= 0.25) return null;
          return getScreenCoord(p);
        };

        const fillPoly = (pts: Array<[number, number, number]>, fill: string, stroke: string, lineWidth = 1.4) => {
          const projected = pts.map(([x, y, z]) => toScreen(x, y, z));
          if (projected.some((p) => p === null)) return;
          ctx.beginPath();
          ctx.moveTo(projected[0]!.x, projected[0]!.y);
          for (let i = 1; i < projected.length; i++) {
            ctx.lineTo(projected[i]!.x, projected[i]!.y);
          }
          ctx.closePath();
          ctx.fillStyle = fill;
          ctx.fill();
          ctx.strokeStyle = stroke;
          ctx.lineWidth = lineWidth;
          ctx.stroke();
        };

        // Main swept delta wings
        fillPoly(
          [[-0.35, 0.0, 0.9], [-2.65, 0.05, -0.55], [-2.35, 0.05, -1.05], [-0.35, 0.0, -0.55]],
          'rgba(15, 23, 42, 0.92)',
          '#00ffcc',
          1.6
        );
        fillPoly(
          [[0.35, 0.0, 0.9], [2.65, 0.05, -0.55], [2.35, 0.05, -1.05], [0.35, 0.0, -0.55]],
          'rgba(15, 23, 42, 0.92)',
          '#00ffcc',
          1.6
        );

        // Swept winglets
        fillPoly(
          [[-2.62, 0.05, -0.55], [-2.62, 0.55, -0.95], [-2.35, 0.05, -1.05]],
          'rgba(239, 68, 68, 0.75)',
          '#fca5a5',
          1.1
        );
        fillPoly(
          [[2.62, 0.05, -0.55], [2.62, 0.55, -0.95], [2.35, 0.05, -1.05]],
          'rgba(16, 185, 129, 0.75)',
          '#6ee7b7',
          1.1
        );

        // Central fuselage body
        fillPoly(
          [[0, 0.0, 2.0], [-0.42, 0.0, 0.65], [-0.32, 0.0, -1.45], [0.32, 0.0, -1.45], [0.42, 0.0, 0.65]],
          '#0f172a',
          '#38bdf8',
          1.6
        );

        // Tinted FPV canopy dome
        fillPoly(
          [[0, 0.1, 1.35], [-0.22, 0.24, 0.45], [0, 0.28, -0.35], [0.22, 0.24, 0.45]],
          'rgba(0, 255, 204, 0.28)',
          '#00ffcc',
          1.2
        );

        // Twin V-tail stabilizers
        fillPoly(
          [[-0.12, 0.02, -0.95], [-0.72, 0.62, -1.55], [-0.15, 0.02, -1.42]],
          'rgba(30, 41, 59, 0.92)',
          '#00ffcc',
          1.2
        );
        fillPoly(
          [[0.12, 0.02, -0.95], [0.72, 0.62, -1.55], [0.15, 0.02, -1.42]],
          'rgba(30, 41, 59, 0.92)',
          '#00ffcc',
          1.2
        );

        // Spinning rear pusher propeller blur disc
        const propS = toScreen(0, 0.05, -1.58);
        if (propS) {
          const propRad = Math.max(3, 0.62 * propS.scale);
          ctx.beginPath();
          ctx.arc(propS.x, propS.y, propRad, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(0, 255, 204, ${0.08 + d.throttle * 0.25})`;
          ctx.fill();
          ctx.strokeStyle = `rgba(0, 255, 204, ${0.25 + d.throttle * 0.65})`;
          ctx.lineWidth = 1.5;
          ctx.stroke();

          // Rotating blade streak
          const spinAng = (performance.now() * (0.015 + d.throttle * 0.045)) % (Math.PI * 2);
          ctx.beginPath();
          ctx.moveTo(propS.x - Math.cos(spinAng) * propRad, propS.y - Math.sin(spinAng) * propRad);
          ctx.lineTo(propS.x + Math.cos(spinAng) * propRad, propS.y + Math.sin(spinAng) * propRad);
          ctx.strokeStyle = '#e2e8f0';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }

        // Port (red) and Starboard (green) navigation LEDs
        const leftTip = toScreen(-2.62, 0.52, -0.95);
        const rightTip = toScreen(2.62, 0.52, -0.95);
        if (leftTip) {
          ctx.beginPath();
          ctx.arc(leftTip.x, leftTip.y, 3, 0, Math.PI * 2);
          ctx.fillStyle = '#ef4444';
          ctx.fill();
        }
        if (rightTip) {
          ctx.beginPath();
          ctx.arc(rightTip.x, rightTip.y, 3, 0, Math.PI * 2);
          ctx.fillStyle = '#10b981';
          ctx.fill();
        }
      } else {
        const droneCenterP = project3D(d.rx, d.ry, d.rz);
        if (droneCenterP.z > 0.2) {
          const dS = getScreenCoord(droneCenterP);
          const dScale = 0.55 * dS.scale;

          // Draw cross-frame carbon fiber rods (diagonal X shape)
          ctx.strokeStyle = '#334155';
          ctx.lineWidth = Math.max(2, dScale * 0.4);

          ctx.beginPath();
          // Arm 1: FL to BR
          ctx.moveTo(dS.x - dScale * 4, dS.y - dScale * 2);
          ctx.lineTo(dS.x + dScale * 4, dS.y + dScale * 2);
          // Arm 2: FR to BL
          ctx.moveTo(dS.x + dScale * 4, dS.y - dScale * 2);
          ctx.lineTo(dS.x - dScale * 4, dS.y + dScale * 2);
          ctx.stroke();

          // Center fuselage avionics stack circle capsule
          ctx.beginPath();
          ctx.arc(dS.x, dS.y, Math.max(3, dScale * 1.5), 0, Math.PI * 2);
          ctx.fillStyle = '#0f172a';
          ctx.strokeStyle = '#00ffcc';
          ctx.lineWidth = 1.5;
          ctx.fill();
          ctx.stroke();

          // Draw four rotor motors (circles) and spinning propeller discs
          const rotorsDir = [
            { dx: -4, dy: -2 }, // Front Left
            { dx: 4, dy: -2 },  // Front Right
            { dx: -4, dy: 2 },  // Back Left
            { dx: 4, dy: 2 },   // Back Right
          ];

          rotorsDir.forEach((r, rIdx) => {
            const rX = dS.x + r.dx * dScale;
            const rY = dS.y + r.dy * dScale;
            const rRad = Math.max(1.5, dScale * 0.8);

            // Motor hub core
            ctx.beginPath();
            ctx.arc(rX, rY, rRad, 0, Math.PI * 2);
            ctx.fillStyle = '#475569';
            ctx.fill();

            // Blades spin discs circles (opacity grows with throttle)
            ctx.beginPath();
            ctx.arc(rX, rY, rRad * 2.8, 0, Math.PI * 2);
            ctx.strokeStyle = `rgba(0, 255, 204, ${0.1 + d.activeMotorV[rIdx] * 0.35})`;
            ctx.lineWidth = 1;
            ctx.stroke();
          });

          // Tail status LED glows (indicates orientation)
          ctx.beginPath();
          ctx.arc(dS.x, dS.y + dScale * 1.8, 3, 0, Math.PI * 2);
          ctx.fillStyle = d.battery < 25 ? '#ef4444' : '#10b981';
          ctx.fill();
        }
      }
    }

    // --- Draw Crash Explosion Sparks ---
    if (activeCrash.current) {
      const crashP = project3D(crashPos.current.x, crashPos.current.y, crashPos.current.z);
      if (crashP.z > 0.4) {
        const crS = getScreenCoord(crashP);
        const radiusExplosion = crashAnimationTimer.current * 95;

        ctx.strokeStyle = `rgba(239, 68, 68, ${Math.max(0, 1.0 - crashAnimationTimer.current / 1.8)})`;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(crS.x, crS.y, radiusExplosion, 0, Math.PI * 2);
        ctx.stroke();

        // Golden fire particles inside the radial sphere sweep
        for (let i = 0; i < 20; i++) {
          const ang = Math.random() * Math.PI * 2;
          const dist = Math.random() * radiusExplosion;
          const px = crS.x + Math.cos(ang) * dist;
          const py = crS.y + Math.sin(ang) * dist;

          ctx.fillStyle = '#f59e0b';
          ctx.fillRect(px, py, 3, 3);
        }
      }
    }

    // --- Extra overlay details: Video noise static & scan lines (for that organic analog analog telemetry look) ---
    if (cameraView === 'FPV') {
      ctx.fillStyle = 'rgba(255,255,255,0.015)';
      for (let sl = 0; sl < height; sl += 6) {
        ctx.fillRect(0, sl, width, 1.5);
      }

      // Add static grain depending on drone coordinates (analogue video link breaks at distance!)
      const distFromStart = Math.sqrt(d.rx*d.rx + d.rz*d.rz);
      const noiseThreshold = Math.min(0.25, (distFromStart / 600) * 0.15); // max 25% grain noise
      if (noiseThreshold > 0.01) {
        ctx.fillStyle = `rgba(255, 255, 255, ${noiseThreshold * 0.45})`;
        for (let ni = 0; ni < 18; ni++) {
          const nSize = Math.random() * 3 + 1;
          const nx = Math.random() * width;
          const ny = Math.random() * height;
          ctx.fillRect(nx, ny, nSize, nSize);
        }
      }
    }

      // --- Corner Mini-Radar (1.2km x 1.2km Valley Map) ---
      if (!isVrMode && eye === 'full' && width > 420 && height > 260) {
        const rSize = 112;
        const rPad = 16;
        const rx = width - rSize - rPad;
        const ry = height - rSize - 68;
        const rCx = rx + rSize / 2;
        const rCy = ry + rSize / 2;
        const mapScale = (rSize / 2 - 6) / 600; // maps ±600m into radar box

        ctx.save();
        ctx.fillStyle = 'rgba(10, 14, 22, 0.72)';
        ctx.strokeStyle = 'rgba(0, 255, 204, 0.32)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(rx, ry, rSize, rSize, 8);
        ctx.fill();
        ctx.stroke();

        // Subtle crosshairs
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
        ctx.beginPath();
        ctx.moveTo(rx + 6, rCy);
        ctx.lineTo(rx + rSize - 6, rCy);
        ctx.moveTo(rCx, ry + 6);
        ctx.lineTo(rCx, ry + rSize - 6);
        ctx.stroke();

        const toRad = (wx: number, wz: number) => ({
          x: rCx + wx * mapScale,
          y: rCy - wz * mapScale,
        });

        // Runway strip on radar
        const rwyTop = toRad(0, 95);
        const rwyBot = toRad(0, -45);
        ctx.strokeStyle = 'rgba(226, 232, 240, 0.65)';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(rwyBot.x, rwyBot.y);
        ctx.lineTo(rwyTop.x, rwyTop.y);
        ctx.stroke();

        // Launch pad dot
        const padPt = toRad(0, 0);
        ctx.fillStyle = '#00ffcc';
        ctx.beginPath();
        ctx.arc(padPt.x, padPt.y, 2, 0, Math.PI * 2);
        ctx.fill();

        // Windmills
        ctx.fillStyle = 'rgba(248, 113, 113, 0.7)';
        [
          { x: -15, z: 45 },
          { x: 30, z: -10 },
          { x: -30, z: -30 },
        ].forEach((wm) => {
          const wp = toRad(wm.x, wm.z);
          ctx.fillRect(wp.x - 1.2, wp.y - 1.2, 2.4, 2.4);
        });

        // Mission targets
        if (currentMissionId === 'RACING') {
          levelGates.current.forEach((g) => {
            if (g.passed) return;
            const gp = toRad(g.position.x, g.position.z);
            ctx.fillStyle = g.active ? '#10b981' : 'rgba(239, 68, 68, 0.65)';
            ctx.beginPath();
            ctx.arc(gp.x, gp.y, g.active ? 3.2 : 1.8, 0, Math.PI * 2);
            ctx.fill();
          });
        } else if (currentMissionId === 'CARGO') {
          const cp = toRad(levelCargo.current.position.x, levelCargo.current.position.z);
          const dp = toRad(-30, 20);
          ctx.fillStyle = '#eab308';
          ctx.fillRect(cp.x - 2, cp.y - 2, 4, 4);
          ctx.strokeStyle = '#eab308';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.arc(dp.x, dp.y, 3.2, 0, Math.PI * 2);
          ctx.stroke();
        } else if (currentMissionId === 'RUNWAY') {
          const targetPt =
            runwayPhaseRef.current === 'TAKEOFF'
              ? toRad(0, 88)
              : runwayPhaseRef.current === 'APPROACH'
                ? toRad(0, -85)
                : toRad(0, -20);
          ctx.fillStyle = runwayPhaseRef.current === 'APPROACH' ? '#f59e0b' : '#00ffcc';
          ctx.beginPath();
          ctx.arc(targetPt.x, targetPt.y, 3.2, 0, Math.PI * 2);
          ctx.fill();
        }

        // Player heading chevron
        const me = toRad(d.rx, d.rz);
        ctx.save();
        ctx.translate(me.x, me.y);
        // Forward vector is (-sinY, cosY); canvas Y is inverted (-cosY)
        ctx.rotate(Math.atan2(-Math.sin(d.yaw), Math.cos(d.yaw)));
        ctx.fillStyle = '#00ffcc';
        ctx.beginPath();
        ctx.moveTo(0, -5);
        ctx.lineTo(3.5, 4);
        ctx.lineTo(0, 2);
        ctx.lineTo(-3.5, 4);
        ctx.closePath();
        ctx.fill();
        ctx.restore();

        // Compact labels & wind indicator
        ctx.font = 'bold 8px monospace';
        ctx.fillStyle = 'rgba(203, 213, 225, 0.75)';
        ctx.textAlign = 'center';
        ctx.fillText('N', rCx, ry + 10);
        ctx.textAlign = 'left';
        ctx.fillStyle = 'rgba(0, 255, 204, 0.75)';
        ctx.fillText('1.2km', rx + 5, ry + rSize - 5);

        ctx.restore();
      }

      ctx.restore();
    }
  };

  // Setup Joystick positions logic on mouse coordinate tracking
  const handleLeftStickStart = (e: React.TouchEvent | React.MouseEvent) => {
    isDraggingLeft.current = true;
    handleLeftStickMove(e);
  };

  const handleLeftStickMove = (e: React.TouchEvent | React.MouseEvent) => {
    if (!isDraggingLeft.current) return;
    const clientX = 'touches' in e ? e.touches[0].clientX : e.clientX;
    const clientY = 'touches' in e ? e.touches[0].clientY : e.clientY;

    const pad = document.getElementById('joystick-left-pad');
    if (pad) {
      const rect = pad.getBoundingClientRect();
      const padCenterX = rect.left + rect.width / 2;
      const padCenterY = rect.top + rect.height / 2;

      // Limit stick handle range to 45px
      const rawX = clientX - padCenterX;
      const rawY = clientY - padCenterY;
      const radiusMax = 45;
      const dist = Math.sqrt(rawX * rawX + rawY * rawY);

      let fx = rawX;
      let fy = rawY;
      if (dist > radiusMax) {
        fx = (rawX / dist) * radiusMax;
        fy = (rawY / dist) * radiusMax;
      }

      setLeftStick({ x: fx / radiusMax, y: -fy / radiusMax }); // invert vertical values match up direction
    }
  };

  const handleLeftStickEnd = () => {
    isDraggingLeft.current = false;
    // Yaw snaps back to center, throttle remains constant at stick state
    setLeftStick((prev) => ({ x: 0, y: prev.y }));
  };

  const handleRightStickStart = (e: React.TouchEvent | React.MouseEvent) => {
    isDraggingRight.current = true;
    handleRightStickMove(e);
  };

  const handleRightStickMove = (e: React.TouchEvent | React.MouseEvent) => {
    if (!isDraggingRight.current) return;
    const clientX = 'touches' in e ? e.touches[0].clientX : e.clientX;
    const clientY = 'touches' in e ? e.touches[0].clientY : e.clientY;

    const pad = document.getElementById('joystick-right-pad');
    if (pad) {
      const rect = pad.getBoundingClientRect();
      const padCenterX = rect.left + rect.width / 2;
      const padCenterY = rect.top + rect.height / 2;

      const rawX = clientX - padCenterX;
      const rawY = clientY - padCenterY;
      const radiusMax = 45;
      const dist = Math.sqrt(rawX * rawX + rawY * rawY);

      let fx = rawX;
      let fy = rawY;
      if (dist > radiusMax) {
        fx = (rawX / dist) * radiusMax;
        fy = (rawY / dist) * radiusMax;
      }

      setRightStick({ x: fx / radiusMax, y: -fy / radiusMax });
    }
  };

  const handleRightStickEnd = () => {
    isDraggingRight.current = false;
    // Right stick (pitch and roll) snaps back strictly to center level
    setRightStick({ x: 0, y: 0 });
  };

  const formatTime = (totalSecs: number) => {
    const mins = Math.floor(totalSecs / 60);
    const secs = Math.floor(totalSecs % 60);
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  const exportFlightLog = () => {
    const listToExport = isReplayModeRef.current ? lastSessionFrames.current : activeSessionFrames.current;
    if (listToExport.length === 0) {
      showToast('No flight data recorded yet — take off first!', 'info');
      return;
    }
    
    try {
      const dataStr = JSON.stringify({
        recordedAt: new Date().toISOString(),
        missionId: currentMissionId,
        dronePreset: dronePreset,
        framesCount: listToExport.length,
        frames: listToExport
      }, null, 2);
      
      const blob = new Blob([dataStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `drone_flight_log_${currentMissionId}_${Date.now()}.json`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      showToast(`Exported ${listToExport.length} frames to JSON.`, 'success');
    } catch (err) {
      console.error(err);
      showToast('Error exporting flight log.', 'error');
    }
  };

  const importFlightLog = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const parsed = JSON.parse(event.target?.result as string);
        if (parsed && Array.isArray(parsed.frames) && parsed.frames.length > 0) {
          lastSessionFrames.current = parsed.frames;
          setHasLastFlight(true);
          updateReplayIndex(0);
          applyReplayFrame(0);
          setReplayMode(true);
          setPlayingReplay(true);
          showToast(`Loaded flight log (${parsed.frames.length} frames).`, 'success');
        } else {
          showToast('Invalid flight log format — no frames found.', 'error');
        }
      } catch (err) {
        console.error(err);
        showToast('Failed to parse flight log JSON file.', 'error');
      }
    };
    reader.readAsText(file);
  };

  return (
    <div className="relative flex-1 bg-[#0b0c10] flex flex-col justify-between overflow-hidden h-full">
      {/* Simulation Screen Window with absolute OSD Overlay items */}
      <div id="simulator-viewport" ref={containerRef} className="relative flex-1 w-full h-full bg-[#111] overflow-hidden">
        {/* Canvas renderer */}
        <canvas
          ref={canvasRef}
          width={800}
          height={500}
          className="w-full h-full block cursor-pointer"
          onDoubleClick={handleDoubleClick}
          title="Double-click for Fullscreen Mode"
        />

        {/* Floating Utilities Top buttons triggers */}
        <div className={`absolute top-4 z-30 flex gap-2 pointer-events-auto transition-all ${isPanelOpen ? 'left-4 sm:left-40' : 'left-28 sm:left-56'}`}>
          <button
            id="camera-view-toggle"
            onClick={() => setCameraView((prev) => {
              if (prev === 'FPV') return 'CHASE';
              if (prev === 'CHASE') return 'SPECTATOR';
              if (prev === 'SPECTATOR') return 'ORBIT';
              return 'FPV';
            })}
            className="p-2 px-3 bg-neutral-900/80 hover:bg-neutral-800 rounded-lg text-xs font-mono font-bold text-neutral-200 border border-neutral-800 shadow-md flex items-center gap-1.5 transition pointer-events-auto active:scale-95"
            title="Toggle Perspective Camera profile (C key)"
          >
            <Eye className="w-4 h-4 text-[#00ffcc]" /> CAM: {cameraView}
          </button>

          <button
            id="vr-view-toggle"
            onClick={() => setIsVrMode((prev) => !prev)}
            className={`p-2 px-3 rounded-lg text-xs font-mono font-bold border shadow-md flex items-center gap-1.5 transition pointer-events-auto active:scale-95 ${
              isVrMode
                ? 'bg-emerald-950/80 border-emerald-500 text-emerald-300'
                : 'bg-neutral-900/80 border-neutral-800 text-neutral-300 hover:bg-neutral-850'
            }`}
            title="Toggle Side-By-Side (SBS) VR Stereoscopic Split (V key)"
          >
            <Sparkles className="w-4 h-4 text-[#00ffcc]" /> VR SBS: {isVrMode ? 'ON' : 'OFF'}
          </button>

          {currentMissionId === 'CARGO' && (
            <button
              id="winch-clamp-trigger"
              onClick={handleWinchAction}
              className={`p-2 px-3 rounded-lg text-xs font-mono font-bold border shadow-md flex items-center gap-1.5 transition pointer-events-auto active:scale-95 ${
                winchStatus === 'LOCKED'
                  ? 'bg-emerald-950/80 border-emerald-500 text-emerald-300'
                  : winchStatus === 'DEPLOYED'
                    ? 'bg-amber-950/80 border-amber-500 text-amber-300'
                    : 'bg-neutral-900/80 border-neutral-800 text-neutral-300'
              }`}
            >
              <Magnet className={`w-4 h-4 ${winchStatus === 'LOCKED' ? 'text-emerald-400 rotate-180' : 'text-neutral-400'}`} /> WINCH: {winchStatus}
            </button>
          )}
        </div>

        {/* Non-blocking Toast Banner */}
        {toast && (
          <div className="absolute top-16 left-1/2 -translate-x-1/2 z-50 pointer-events-none">
            <div className={`px-3.5 py-1.5 rounded-lg border text-xs font-mono font-bold shadow-xl backdrop-blur-md ${
              toast.type === 'success'
                ? 'bg-emerald-950/90 border-emerald-500/70 text-emerald-300'
                : toast.type === 'error'
                  ? 'bg-rose-950/90 border-rose-500/70 text-rose-300'
                  : 'bg-neutral-900/90 border-[#00ffcc]/50 text-[#00ffcc]'
            }`}>
              {toast.msg}
            </div>
          </div>
        )}

        {/* Compact Top-Center Mission Objective Pill */}
        {!isVrMode && missionStatusText && (
          <div className="hidden xl:flex absolute top-4 left-1/2 -translate-x-1/2 z-20 pointer-events-none">
            <div className={`px-3 py-1.5 rounded-lg text-[10px] font-mono font-bold border backdrop-blur-md shadow-md ${
              isMissionSuccess
                ? 'bg-emerald-950/80 border-emerald-500/60 text-emerald-300'
                : 'bg-neutral-950/70 border-neutral-800 text-neutral-200'
            }`}>
              {missionStatusText}
            </div>
          </div>
        )}

        {/* Transparent high-contrast FPV HUD overlay displays on top of canvas */}
        <TelemetryHUD
          telemetry={telemetry}
          mode={mode}
          dronePreset={dronePreset}
          missionName={missionName}
          //missionStatusText={missionStatusText}
          isMissionSuccess={isMissionSuccess}
          score={score}
          timeElapsed={telemetry.flightTime}
          hasCargo={hasCargo}
          cargoDelivered={cargoDelivered}
          isVrMode={isVrMode}
        />
      </div>

      {/* Docked Flight Data Recorder Strip (outside viewport so it never overlaps HUD or runway) */}
      <div className="z-30 shrink-0 flex flex-col gap-1.5 bg-neutral-950/95 px-4 py-2 border-t border-neutral-900">
          {/* Upper row: FDR status, frame metrics, camera toggling, and export */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] sm:text-xs font-mono">
            
            {/* FDR Left status */}
            <div className="flex items-center gap-2">
              {isReplayMode ? (
                <div className="flex items-center gap-1.5 px-2 py-0.5 bg-sky-950 text-sky-400 border border-sky-500/35 rounded font-bold animate-pulse">
                  <span className="w-2 h-2 rounded-full bg-sky-400" /> REPLAYING
                </div>
              ) : (
                <div className="flex items-center gap-1.5 px-2 py-0.5 bg-rose-955 text-rose-400 border border-rose-500/35 rounded font-bold">
                  <span className="w-2.5 h-2.5 rounded-full bg-rose-550 animate-ping absolute" />
                  <span className="w-2.5 h-2.5 rounded-full bg-rose-600 relative" />
                  <span>FDR: RECORDING</span>
                </div>
              )}
              <span className="text-neutral-400 text-[10px] sm:text-[11px]">
                {isReplayMode 
                  ? `Fr: ${Math.floor(replayIndex) + 1} / ${lastSessionFrames.current.length}` 
                  : `Buf: ${activeSessionFrames.current.length} fr`
                }
              </span>
            </div>

            {/* FDR Controls center */}
            <div className="flex items-center gap-1">
              {isReplayMode ? (
                <>
                  <button
                    onClick={() => setPlayingReplay(!isPlayingReplay)}
                    className="p-1 px-2 sm:px-3 bg-neutral-900 hover:bg-neutral-800 border border-neutral-800 rounded font-bold text-neutral-200 flex items-center gap-1 transition"
                    title="Play/Pause Replay"
                  >
                    {isPlayingReplay ? <Pause className="w-3 h-3 text-amber-400 fill-amber-400" /> : <Play className="w-3 h-3 text-emerald-400 fill-emerald-400" />}
                    {isPlayingReplay ? 'PAUSE' : 'PLAY'}
                  </button>

                  <button
                    onClick={() => {
                      updateReplayIndex(0);
                      applyReplayFrame(0);
                    }}
                    className="p-1 px-2 bg-neutral-900 hover:bg-neutral-800 border border-neutral-800 rounded text-neutral-300"
                    title="Skip to Start"
                  >
                    <SkipBack className="w-3 h-3" />
                  </button>

                  {/* Speed cycle button */}
                  <button
                    onClick={() => {
                      const speeds = [0.5, 1.0, 2.0, 4.0];
                      const curIdx = speeds.indexOf(replaySpeed);
                      const nextSpeed = speeds[(curIdx + 1) % speeds.length];
                      updateReplaySpeed(nextSpeed);
                    }}
                    className="p-1 px-2 bg-neutral-900 hover:bg-neutral-800 border border-neutral-800 rounded text-neutral-300 font-bold"
                    title="Cycle Playback Speed"
                  >
                    {replaySpeed}x
                  </button>
                </>
              ) : (
                <button
                  onClick={() => {
                    if (activeSessionFrames.current.length > 10) {
                      lastSessionFrames.current = [...activeSessionFrames.current];
                      setHasLastFlight(true);
                      updateReplayIndex(0);
                      applyReplayFrame(0);
                      setReplayMode(true);
                      setPlayingReplay(true);
                    } else {
                      showToast('Take off and fly first to record flight data!', 'info');
                    }
                  }}
                  disabled={activeSessionFrames.current.length <= 10}
                  className={`p-1 px-2 sm:px-3 rounded font-bold flex items-center gap-1 transition text-[10px] sm:text-[11px] ${
                    activeSessionFrames.current.length > 10
                      ? 'bg-sky-600 hover:bg-sky-500 border border-sky-500 text-white'
                      : 'bg-neutral-900 text-neutral-600 border border-neutral-800 cursor-not-allowed'
                  }`}
                  title="Instant Replay the current active flight session"
                >
                  <History className="w-3 h-3" /> INSTANT REPLAY
                </button>
              )}

              {/* Replay Last session toggle */}
              {hasLastFlight && !isReplayMode && (
                <button
                  onClick={() => {
                    updateReplayIndex(0);
                    applyReplayFrame(0);
                    setReplayMode(true);
                    setPlayingReplay(true);
                  }}
                  className="p-1 px-2 bg-emerald-950/80 hover:bg-emerald-900 border border-emerald-550/50 rounded font-bold text-emerald-400 text-[10px] sm:text-[11px]"
                  title="Replay the last completed mission/flight"
                >
                  REPLAY LAST
                </button>
              )}

              {isReplayMode && (
                <button
                  onClick={() => {
                    setReplayMode(false);
                    setPlayingReplay(false);
                    initializeSimulation(); // reset and return to pilot control
                  }}
                  className="p-1 px-2 bg-red-950/80 hover:bg-red-900 border border-red-550/50 rounded text-red-400 font-bold"
                  title="Exit replay and return to active pilot flight controls"
                >
                  EXIT
                </button>
              )}
            </div>

            {/* FDR Right utilities: Camera changer & JSON exports */}
            <div className="flex items-center gap-1.5">
              <span className="text-neutral-500 text-[10px] hidden sm:inline">ANG:</span>
              <select
                value={cameraView}
                onChange={(e) => setCameraView(e.target.value as any)}
                className="bg-neutral-900 border border-neutral-800 text-neutral-300 rounded p-1 text-[10px] sm:text-[11px] focus:outline-none"
              >
                <option value="FPV">🎥 FPV</option>
                <option value="CHASE">🎥 CHASE</option>
                <option value="SPECTATOR">🎥 SPECTATOR</option>
                <option value="ORBIT">🎥 ORBIT</option>
              </select>

              {/* Export flight log button */}
              <button
                onClick={exportFlightLog}
                className="p-1 px-1.5 sm:px-2 bg-neutral-900 hover:bg-neutral-800 border border-neutral-800 rounded text-neutral-350 flex items-center gap-1 text-[10px] sm:text-[11px]"
                title="Download Telemetry telemetry profile logs as JSON file"
              >
                <Download className="w-3 h-3 text-neutral-400" />
                <span className="hidden md:inline">EXPORT</span>
              </button>

              {/* Import flight log button */}
              <label className="p-1 px-1.5 sm:px-2 bg-neutral-900 hover:bg-neutral-800 border border-neutral-800 rounded text-neutral-350 flex items-center gap-1 text-[10px] sm:text-[11px] cursor-pointer">
                <Upload className="w-3 h-3 text-neutral-400" />
                <span className="hidden md:inline">IMPORT</span>
                <input type="file" accept=".json" onChange={importFlightLog} className="hidden" />
              </label>
            </div>

          </div>

          {/* Progress scrubbing timeline slider (only visible in Replay Mode or as disabled in Live Mode) */}
          <div className="flex items-center gap-3 mt-0.5 font-mono">
            <span className="text-[9px] sm:text-[10px] text-neutral-500 min-w-[30px]">
              {isReplayMode 
                ? formatTime(Math.floor(lastSessionFrames.current[Math.floor(replayIndex)]?.timeElapsed || 0)) 
                : formatTime(timeElapsed.current)
              }
            </span>
            
            <input
              type="range"
              min={0}
              max={isReplayMode ? Math.max(0, lastSessionFrames.current.length - 1) : 100}
              value={isReplayMode ? Math.floor(replayIndex) : 100}
              disabled={!isReplayMode}
              onChange={(e) => {
                if (isReplayMode) {
                  const newIdx = parseInt(e.target.value);
                  updateReplayIndex(newIdx);
                  applyReplayFrame(newIdx);
                }
              }}
              className={`h-1 flex-1 rounded-lg appearance-none cursor-pointer ${
                isReplayMode 
                  ? 'bg-sky-950 accent-sky-450 border border-sky-850/45' 
                  : 'bg-neutral-900 accent-neutral-600 border border-neutral-800'
              }`}
            />

            <span className="text-[9px] sm:text-[10px] text-neutral-500 min-w-[30px] text-right">
              {isReplayMode 
                ? formatTime(Math.floor(lastSessionFrames.current[lastSessionFrames.current.length - 1]?.timeElapsed || 0)) 
                : '--:--'
              }
            </span>
          </div>
      </div>

      {/* Dual Virtual RCTransmitter RCJoysticks (Simulating joystick triggers for click/drag controls) */}
      <div className="h-[140px] border-t border-neutral-900 bg-neutral-950/95 flex justify-between items-center px-8 z-20 shrink-0">
        
        {/* Left Stick controller : Throttle + Yaw */}
        <div className="flex items-center gap-4">
          <div className="flex flex-col text-[10px] text-neutral-500 font-mono">
            <span className="font-bold text-neutral-300 uppercase">Left Stick (Mode 2)</span>
            <span>Vertical: Throttle Engine Power</span>
            <span>Horizontal: Yaw Rotation Heading</span>
          </div>

          <div
            id="joystick-left-pad"
            className="w-[100px] h-[100px] rounded-full bg-neutral-900 border-2 border-neutral-800 relative flex items-center justify-center cursor-crosshair touch-none select-none"
            onMouseDown={handleLeftStickStart}
            onMouseMove={handleLeftStickMove}
            onMouseUp={handleLeftStickEnd}
            onMouseLeave={handleLeftStickEnd}
            onTouchStart={handleLeftStickStart}
            onTouchMove={handleLeftStickMove}
            onTouchEnd={handleLeftStickEnd}
          >
            {/* Center concentric target lines */}
            <div className="absolute w-full h-[1px] bg-neutral-800/60" />
            <div className="absolute h-full w-[1px] bg-neutral-800/60" />
            <div className="absolute w-12 h-12 border border-neutral-800/40 rounded-full" />

            {/* Simulated Dynamic knob stick handle */}
            <div
              className="w-8 h-8 rounded-full bg-gradient-to-br from-neutral-700 to-neutral-850 shadow-md border border-neutral-600 flex items-center justify-center absolute transition-all duration-75 pointer-events-none"
              style={{
                left: `calc(50% - 16px + ${leftStick.x * 35}px)`,
                top: `calc(50% - 16px - ${leftStick.y * 35}px)`,
              }}
            >
              <div className="w-2.5 h-2.5 rounded-full bg-red-400/80" />
            </div>
          </div>
        </div>

        {/* Info panel in center stick space */}
        <div className="hidden lg:flex flex-col items-center max-w-sm text-center">
          <div className="flex items-center gap-1.5 text-xs font-bold font-mono uppercase mb-1">
            <Gamepad className={`w-4 h-4 ${gamepadName ? 'text-[#00ffcc]' : 'text-neutral-500'}`} />
            <span className={gamepadName ? 'text-[#00ffcc]' : 'text-neutral-400'}>
              {gamepadName ? `RC Pad: ${gamepadName}` : 'Transmitter Ready'}
            </span>
          </div>
          <p className="text-[11px] text-neutral-500 leading-tight">
            Use <kbd className="bg-neutral-900 text-neutral-300 p-0.5 px-1 font-mono rounded text-[10px] border border-neutral-800">W, A, S, D</kbd>, <kbd className="bg-neutral-900 text-neutral-300 p-0.5 px-1 font-mono rounded text-[10px] border border-neutral-800">Arrow keys</kbd>, virtual sticks, or any USB gamepad / RC radio.
          </p>
        </div>

        {/* Right Stick controller : Pitch + Roll */}
        <div className="flex items-center gap-4">
          <div
            id="joystick-right-pad"
            className="w-[100px] h-[100px] rounded-full bg-neutral-900 border-2 border-neutral-800 relative flex items-center justify-center cursor-crosshair touch-none select-none"
            onMouseDown={handleRightStickStart}
            onMouseMove={handleRightStickMove}
            onMouseUp={handleRightStickEnd}
            onMouseLeave={handleRightStickEnd}
            onTouchStart={handleRightStickStart}
            onTouchMove={handleRightStickMove}
            onTouchEnd={handleRightStickEnd}
          >
            {/* Concentric targets */}
            <div className="absolute w-full h-[1px] bg-neutral-800/60" />
            <div className="absolute h-full w-[1px] bg-neutral-800/60" />
            <div className="absolute w-12 h-12 border border-neutral-800/40 rounded-full" />

            {/* Dynamic knob handle */}
            <div
              className="w-8 h-8 rounded-full bg-gradient-to-br from-neutral-700 to-neutral-850 shadow-md border border-neutral-600 flex items-center justify-center absolute pointer-events-none"
              style={{
                left: `calc(50% - 16px + ${rightStick.x * 35}px)`,
                top: `calc(50% - 16px - ${rightStick.y * 35}px)`,
              }}
            >
              <div className="w-2.5 h-2.5 rounded-full bg-[#00ffcc]/80" />
            </div>
          </div>

          <div className="flex flex-col text-[10px] text-neutral-500 font-mono text-right">
            <span className="font-bold text-neutral-300 uppercase">Right Stick (Mode 2)</span>
            <span>Vertical: Pitch Nose Tilt</span>
            <span>Horizontal: Roll Arms Roll</span>
          </div>
        </div>

      </div>
    </div>
  );
};
