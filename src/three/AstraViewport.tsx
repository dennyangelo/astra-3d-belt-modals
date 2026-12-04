import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RectAreaLightUniformsLib } from 'three/addons/lights/RectAreaLightUniformsLib.js';
import {
  AnimatedPartRig,
  AstraStationRig,
  buildAstraStation,
} from './buildAstraStation';
import {
  createSingleDoorState,
  DEFAULT_BG_COLOR,
  DEFAULT_CAR_COLOR,
  DEFAULT_FLOOR_COLOR,
  DEFAULT_GLOW_COLOR,
  DOOR_PRESETS,
  DoorPartId,
  DoorStateMap,
  ExportProgressState,
  SceneBackdropId,
  SceneModeId,
  SEAT_PRESETS,
  SeatbeltZoomStyleId,
  SeatId,
  UnfastenedSeatMap,
  VIDEO_RESOLUTIONS,
  VideoExportConfig,
} from './carTypes';

export type CameraPresetId =
  | 'hero'
  | 'icon-high'
  | 'low-showroom'
  | 'rear-34'
  | 'cabin-windshield'
  | 'cabin-door'
  | 'cabin-top';

export interface AstraViewportHandle {
  setCameraPreset: (preset: CameraPresetId) => void;
  replaySeatbeltZoom: () => void;
  exportCurrentLoopVideo: (
    config: VideoExportConfig,
    fileSlug: string
  ) => Promise<void>;
  exportAllSixVideos: (config: VideoExportConfig) => Promise<void>;
  exportPngSnapshot: (
    config: VideoExportConfig,
    fileSlug: string
  ) => Promise<void>;
  cancelExport: () => void;
}

interface AstraViewportProps {
  sceneMode: SceneModeId;
  doorStates: DoorStateMap;
  unfastenedSeats: UnfastenedSeatMap;
  seatbeltZoomStyle: SeatbeltZoomStyleId;
  glowColorHex: string;
  carColorHex: string;
  floorColorHex: string;
  backgroundColorHex: string;
  plateText: string;
  backdrop: SceneBackdropId;
  autoSpin: boolean;
  loopDurationSec: number;
  onToggleSeat?: (seatId: SeatId) => void;
  onExportProgress: (state: ExportProgressState) => void;
  onExportError: (msg: string | null) => void;
}

function deriveGlowSecondaryHex(primaryHex: string): string {
  const c = new THREE.Color(primaryHex);
  c.lerp(new THREE.Color(0xffffff), 0.56);
  return `#${c.getHexString()}`;
}

const CAMERA_PRESETS: Record<
  CameraPresetId,
  { pos: [number, number, number]; target: [number, number, number] }
> = {
  hero: { pos: [4.75, 2.35, 4.95], target: [0, 0.72, 0] },
  'icon-high': { pos: [4.35, 3.25, 4.55], target: [0, 0.65, 0] },
  'low-showroom': { pos: [5.15, 1.38, 4.85], target: [0, 0.72, 0] },
  'rear-34': { pos: [4.65, 2.35, -4.95], target: [0, 0.72, 0] },
  'cabin-windshield': { pos: [0.22, 1.92, 1.46], target: [0, 0.58, -0.38] },
  'cabin-door': { pos: [1.85, 1.56, 0.82], target: [-0.05, 0.58, -0.34] },
  'cabin-top': { pos: [0.0, 2.55, 0.68], target: [0, 0.50, -0.38] },
};

const SEAT_CENTERS: Record<SeatId, [number, number, number]> = {
  bestuurder: [0.35, 0.62, -0.02],
  bijrijder: [-0.35, 0.62, -0.02],
  linksachter: [0.385, 0.64, -0.78],
  middenachter: [0.0, 0.64, -0.78],
  rechtsachter: [-0.385, 0.64, -0.78],
};

function getSeatbeltDoorSide(seats: UnfastenedSeatMap): 1 | -1 {
  const leftOrCenter =
    seats.bestuurder || seats.linksachter || seats.middenachter;
  const rightOnly = (seats.bijrijder || seats.rechtsachter) && !leftOrCenter;
  return rightOnly ? -1 : 1;
}

interface SeatbeltChoreography {
  isIdle: boolean;
  startPos: THREE.Vector3;
  midPos: THREE.Vector3;
  endPos: THREE.Vector3;
  startTarget: THREE.Vector3;
  endTarget: THREE.Vector3;
  doorSide: 1 | -1;
}

/**
 * Dynamically calculates deep, ultra-clean 3D cabin framing based on EXACTLY which
 * and how many of the 5 seatbelts are unfastened:
 *  - 0 unfastened -> Clean exterior idle showcase (solid closed roof, zero cabin glow)
 *  - 1 unfastened -> Deep macro-cabin zoom right inside the car directly onto that 1 seat!
 *  - 2..5 unfastened -> Smooth adaptive zoom centered tightly on the unfastened cluster
 */
function computeSeatbeltChoreography(
  style: SeatbeltZoomStyleId,
  seats: UnfastenedSeatMap
): SeatbeltChoreography {
  const activeIds = SEAT_PRESETS.filter((s) => seats[s.id]).map((s) => s.id);
  const doorSide = getSeatbeltDoorSide(seats);

  // Clean, tranquil exterior IDLE pose when all 5 seatbelts are fastened
  const idlePos = new THREE.Vector3(3.85, 1.86, 4.45);
  const idleTarget = new THREE.Vector3(0, 0.72, 0.05);

  if (activeIds.length === 0) {
    return {
      isIdle: true,
      startPos: idlePos.clone(),
      midPos: idlePos.clone(),
      endPos: idlePos.clone(),
      startTarget: idleTarget.clone(),
      endTarget: idleTarget.clone(),
      doorSide,
    };
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let sumX = 0;
  let sumY = 0;
  let sumZ = 0;

  for (const id of activeIds) {
    const [x, y, z] = SEAT_CENTERS[id];
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
    sumX += x;
    sumY += y;
    sumZ += z;
  }

  const n = activeIds.length;
  const cx = sumX / n;
  const cy = sumY / n;
  const cz = sumZ / n;
  const spanX = maxX - minX;
  const spanZ = maxZ - minZ;

  // Compact spread factor: 0.0 for 1 seat (deepest macro zoom!), ~0.72 for 2-3 same-row seats, ~1.05 for all 5
  const spread = Math.hypot(spanX * 0.92, spanZ * 1.05);

  if (style === 'door-open-zoom') {
    const endTarget = new THREE.Vector3(cx, cy - 0.03, cz - 0.02);
    const endPos = new THREE.Vector3(
      doorSide * (1.28 + spread * 0.56),
      cy + 0.58 + spread * 0.44,
      cz + 0.66 + spread * 0.44
    );
    return {
      isIdle: false,
      startPos: new THREE.Vector3(doorSide * 4.15, 1.92, 4.25),
      midPos: new THREE.Vector3(doorSide * 2.55, 1.62, 1.85),
      endPos,
      startTarget: idleTarget.clone(),
      endTarget,
      doorSide,
    };
  }

  if (style === 'top-cockpit') {
    const endTarget = new THREE.Vector3(cx, cy - 0.04, cz);
    const endPos = new THREE.Vector3(
      cx * 0.52,
      cy + 1.24 + spread * 0.88,
      cz + 0.38 + spread * 0.52
    );
    return {
      isIdle: false,
      startPos: new THREE.Vector3(3.65, 2.05, 4.35),
      midPos: new THREE.Vector3(1.15, 2.48, 2.05),
      endPos,
      startTarget: idleTarget.clone(),
      endTarget,
      doorSide,
    };
  }

  // Default: 'windshield-panoramic' — swoops deep over the front hood & windshield right inside the cabin!
  const sideBias =
    Math.abs(cx) < 0.08 ? 0.16 : Math.sign(cx) * (n === 1 ? 0.18 : 0.12);
  const endTarget = new THREE.Vector3(cx, cy - 0.03, cz - 0.04);
  const endPos = new THREE.Vector3(
    cx * 0.64 + sideBias,
    cy + 0.82 + spread * 0.50,
    cz + 1.02 + spread * 0.72
  );

  return {
    isIdle: false,
    startPos: new THREE.Vector3(3.65, 1.82, 4.45),
    midPos: new THREE.Vector3(1.02, 1.68, 2.28),
    endPos,
    startTarget: idleTarget.clone(),
    endTarget,
    doorSide,
  };
}

/** Silky 60fps automotive quintic ease-in-out curve */
function easeInOutQuint(t: number): number {
  const x = THREE.MathUtils.clamp(t, 0, 1);
  return x < 0.5
    ? 16 * x * x * x * x * x
    : 1 - Math.pow(-2 * x + 2, 5) / 2;
}

/** Crisp ease-out quart for snappy pull-in settle */
function easeOutQuart(t: number): number {
  const inv = 1 - THREE.MathUtils.clamp(t, 0, 1);
  return 1 - inv * inv * inv * inv;
}

function evalQuadBezier(
  out: THREE.Vector3,
  p0: THREE.Vector3,
  p1: THREE.Vector3,
  p2: THREE.Vector3,
  t: number
): THREE.Vector3 {
  const omt = 1 - t;
  out.set(
    omt * omt * p0.x + 2 * omt * t * p1.x + t * t * p2.x,
    omt * omt * p0.y + 2 * omt * t * p1.y + t * t * p2.y,
    omt * omt * p0.z + 2 * omt * t * p1.z + t * t * p2.z
  );
  return out;
}

function detectSoftwareWebGL(): boolean {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param));
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return false;
  }
}

function createAutomotiveStudioScene(): THREE.Scene {
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x0b0e14);

  const addPanel = (
    w: number,
    h: number,
    pos: [number, number, number],
    lookAt: [number, number, number],
    hex: number,
    intensity = 1
  ) => {
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(hex).multiplyScalar(intensity),
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
    mesh.position.set(...pos);
    mesh.lookAt(...lookAt);
    envScene.add(mesh);
  };

  addPanel(14, 3.2, [0, 7.5, 0], [0, 0, 0], 0xffffff, 2.8);
  addPanel(12, 1.8, [7.2, 4.2, 0.5], [0, 0.8, 0], 0xe8f1ff, 2.1);
  addPanel(12, 1.8, [-7.2, 4.2, -0.5], [0, 0.8, 0], 0xfff4e6, 1.9);
  addPanel(8, 2.2, [0, 3.6, 8.5], [0, 0.7, 0], 0xf8fafc, 1.8);
  addPanel(8, 2.2, [0, 3.6, -8.5], [0, 0.7, 0], 0xdce8fa, 1.7);
  addPanel(16, 1.4, [8.5, 1.1, 0], [0, 0.6, 0], 0x94a3b8, 0.95);
  addPanel(16, 1.4, [-8.5, 1.1, 0], [0, 0.6, 0], 0x94a3b8, 0.95);

  return envScene;
}

function pickBestVideoMimeType(): { mimeType: string; ext: string } {
  const candidates = [
    { mimeType: 'video/webm;codecs=vp9', ext: 'webm' },
    { mimeType: 'video/webm;codecs=vp8', ext: 'webm' },
    { mimeType: 'video/webm', ext: 'webm' },
    { mimeType: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' },
    { mimeType: 'video/mp4', ext: 'mp4' },
  ];
  if (typeof MediaRecorder === 'undefined') {
    return { mimeType: '', ext: 'webm' };
  }
  for (const c of candidates) {
    if (MediaRecorder.isTypeSupported(c.mimeType)) {
      return c;
    }
  }
  return { mimeType: '', ext: 'webm' };
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// Module-scope pre-allocated math objects (zero GC in render loop)
const _camGoalPos = new THREE.Vector3();
const _camGoalTarget = new THREE.Vector3();
const _raycaster = new THREE.Raycaster();
const _pointerNdc = new THREE.Vector2();

export const AstraViewport = forwardRef<AstraViewportHandle, AstraViewportProps>(
  function AstraViewport(
    {
      sceneMode,
      doorStates,
      unfastenedSeats,
      seatbeltZoomStyle,
      glowColorHex,
      carColorHex,
      floorColorHex,
      backgroundColorHex,
      plateText,
      backdrop,
      autoSpin,
      loopDurationSec,
      onToggleSeat,
      onExportProgress,
      onExportError,
    },
    ref
  ) {
    const mountRef = useRef<HTMLDivElement | null>(null);
    const [webglUnavailable, setWebglUnavailable] = useState(false);

    // Mutable refs so React state changes never tear down the WebGL context
    const sceneModeRef = useRef<SceneModeId>(sceneMode);
    const doorStatesRef = useRef<DoorStateMap>(doorStates);
    const unfastenedSeatsRef = useRef<UnfastenedSeatMap>(unfastenedSeats);
    const seatbeltZoomStyleRef = useRef<SeatbeltZoomStyleId>(seatbeltZoomStyle);
    const onToggleSeatRef = useRef(onToggleSeat);
    const autoSpinRef = useRef<boolean>(autoSpin);
    const loopDurationRef = useRef<number>(loopDurationSec);
    const backdropRef = useRef<SceneBackdropId>(backdrop);
    const plateTextRef = useRef<string>(plateText);
    const carColorRef = useRef<string>(carColorHex || DEFAULT_CAR_COLOR);
    const glowColorRef = useRef<string>(glowColorHex || DEFAULT_GLOW_COLOR);
    const floorColorRef = useRef<string>(floorColorHex || DEFAULT_FLOOR_COLOR);
    const bgColorRef = useRef<string>(backgroundColorHex || DEFAULT_BG_COLOR);
    const lastAppliedCarColorRef = useRef<string>(carColorHex || DEFAULT_CAR_COLOR);
    const isRecordingRef = useRef<boolean>(false);
    const cancelRecordRef = useRef<boolean>(false);

    // Three.js scene handles
    const rigRef = useRef<AstraStationRig | null>(null);
    const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
    const sceneRef = useRef<THREE.Scene | null>(null);
    const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
    const controlsRef = useRef<OrbitControls | null>(null);
    const studioFloorRef = useRef<THREE.Mesh | null>(null);
    const isSoftwareGlRef = useRef<boolean>(false);

    // Smooth 60fps camera glide transition (used for dynamic seat re-framing & presets)
    const cameraTransitionRef = useRef<{
      active: boolean;
      pos: THREE.Vector3;
      target: THREE.Vector3;
      lambda: number;
    }>({
      active: false,
      pos: new THREE.Vector3(),
      target: new THREE.Vector3(),
      lambda: 5.2,
    });

    // Clean exterior-to-deep-interior 60fps Bezier dive choreography
    const seatbeltIntroRef = useRef<{
      active: boolean;
      elapsed: number;
      startPos: THREE.Vector3;
      midPos: THREE.Vector3;
      endPos: THREE.Vector3;
      startTarget: THREE.Vector3;
      endTarget: THREE.Vector3;
      isIdle: boolean;
    }>({
      active: false,
      elapsed: 0,
      startPos: new THREE.Vector3(),
      midPos: new THREE.Vector3(),
      endPos: new THREE.Vector3(),
      startTarget: new THREE.Vector3(),
      endTarget: new THREE.Vector3(),
      isIdle: false,
    });

    const cabinRevealRef = useRef<number>(0);

    const triggerSeatbeltIntroDive = (
      style: SeatbeltZoomStyleId,
      seats: UnfastenedSeatMap,
      snapFromExterior: boolean
    ) => {
      const choreo = computeSeatbeltChoreography(style, seats);
      cameraTransitionRef.current.active = false;

      if (controlsRef.current) {
        controlsRef.current.minDistance = 0.72;
      }

      if (choreo.isIdle) {
        // Clean exterior idle
        seatbeltIntroRef.current.active = false;
        cameraTransitionRef.current = {
          active: true,
          pos: choreo.endPos.clone(),
          target: choreo.endTarget.clone(),
          lambda: 4.8,
        };
        return;
      }

      seatbeltIntroRef.current = {
        active: true,
        elapsed: 0,
        startPos: choreo.startPos,
        midPos: choreo.midPos,
        endPos: choreo.endPos,
        startTarget: choreo.startTarget,
        endTarget: choreo.endTarget,
        isIdle: false,
      };

      if (snapFromExterior && cameraRef.current && controlsRef.current) {
        cameraRef.current.position.copy(choreo.startPos);
        controlsRef.current.target.copy(choreo.startTarget);
        controlsRef.current.update();
        cabinRevealRef.current = 0;
        rigRef.current?.setCabinReveal(0);
      }
    };

    const glideToSeatbeltFraming = (
      style: SeatbeltZoomStyleId,
      seats: UnfastenedSeatMap
    ) => {
      const choreo = computeSeatbeltChoreography(style, seats);
      seatbeltIntroRef.current.active = false;
      if (controlsRef.current) {
        controlsRef.current.minDistance = 0.72;
      }
      cameraTransitionRef.current = {
        active: true,
        pos: choreo.endPos.clone(),
        target: choreo.endTarget.clone(),
        lambda: choreo.isIdle ? 4.4 : 5.4,
      };
    };

    // Sync refs
    useEffect(() => {
      onToggleSeatRef.current = onToggleSeat;
    }, [onToggleSeat]);

    useEffect(() => {
      doorStatesRef.current = doorStates;
    }, [doorStates]);

    useEffect(() => {
      autoSpinRef.current = autoSpin;
    }, [autoSpin]);

    useEffect(() => {
      loopDurationRef.current = loopDurationSec;
    }, [loopDurationSec]);

    // React dynamically whenever unfastenedSeats changes in 'gordels' mode:
    // Smoothly zooms deeper onto the exact active unfastened seat(s), or glides cleanly back to exterior idle!
    const mountedOnceRef = useRef(false);
    useEffect(() => {
      unfastenedSeatsRef.current = unfastenedSeats;
      if (!mountedOnceRef.current) return;
      if (sceneModeRef.current === 'gordels' && !isRecordingRef.current) {
        glideToSeatbeltFraming(seatbeltZoomStyleRef.current, unfastenedSeats);
      }
    }, [unfastenedSeats]);

    // React cleanly to sceneMode & seatbeltZoomStyle changes
    const prevModeRef = useRef<SceneModeId | null>(null);
    const prevStyleRef = useRef<SeatbeltZoomStyleId | null>(null);

    useEffect(() => {
      sceneModeRef.current = sceneMode;
      seatbeltZoomStyleRef.current = seatbeltZoomStyle;

      const modeChanged = prevModeRef.current !== sceneMode;
      const styleChanged = prevStyleRef.current !== seatbeltZoomStyle;
      prevModeRef.current = sceneMode;
      prevStyleRef.current = seatbeltZoomStyle;

      if (sceneMode === 'gordels' && modeChanged) {
        triggerSeatbeltIntroDive(
          seatbeltZoomStyle,
          unfastenedSeatsRef.current,
          true
        );
      } else if (sceneMode === 'gordels' && styleChanged) {
        glideToSeatbeltFraming(seatbeltZoomStyle, unfastenedSeatsRef.current);
      } else if (sceneMode === 'deuren' && modeChanged) {
        seatbeltIntroRef.current.active = false;
        if (controlsRef.current) {
          controlsRef.current.minDistance = 3.6;
        }
        const hero = CAMERA_PRESETS.hero;
        cameraTransitionRef.current = {
          active: true,
          pos: new THREE.Vector3(...hero.pos),
          target: new THREE.Vector3(...hero.target),
          lambda: 5.5,
        };
      }
    }, [sceneMode, seatbeltZoomStyle]);

    useEffect(() => {
      plateTextRef.current = plateText;
      rigRef.current?.updatePlateText(plateText);
    }, [plateText]);

    useEffect(() => {
      const hex = glowColorHex || DEFAULT_GLOW_COLOR;
      glowColorRef.current = hex;
      rigRef.current?.updateGlowColors(hex, deriveGlowSecondaryHex(hex));
    }, [glowColorHex]);

    useEffect(() => {
      const hex = carColorHex || DEFAULT_CAR_COLOR;
      carColorRef.current = hex;
      if (rigRef.current && lastAppliedCarColorRef.current !== hex) {
        lastAppliedCarColorRef.current = hex;
        rigRef.current.updateCarColor(hex);
      }
    }, [carColorHex]);

    useEffect(() => {
      const hex = floorColorHex || DEFAULT_FLOOR_COLOR;
      floorColorRef.current = hex;
      const floor = studioFloorRef.current;
      if (floor) {
        (floor.material as THREE.MeshStandardMaterial).color.set(hex);
      }
    }, [floorColorHex]);

    const applyBackdropToScene = (
      mode: SceneBackdropId,
      renderer: THREE.WebGLRenderer,
      scene: THREE.Scene,
      rig: AstraStationRig,
      studioFloor: THREE.Mesh
    ) => {
      const customBg = new THREE.Color(bgColorRef.current || DEFAULT_BG_COLOR);
      if (mode === 'transparent') {
        scene.background = null;
        scene.fog = null;
        renderer.setClearColor(0x000000, 0);
        rig.contactShadow.visible = false;
        studioFloor.visible = false;
      } else if (mode === 'chroma-green') {
        scene.background = new THREE.Color(0x00ff00);
        scene.fog = null;
        renderer.setClearColor(0x00ff00, 1);
        rig.contactShadow.visible = false;
        studioFloor.visible = false;
      } else if (mode === 'pure-black') {
        scene.background = new THREE.Color(0x000000);
        scene.fog = null;
        renderer.setClearColor(0x000000, 1);
        rig.contactShadow.visible = false;
        studioFloor.visible = false;
      } else if (mode === 'custom-color') {
        scene.background = customBg;
        scene.fog = null;
        renderer.setClearColor(customBg, 1);
        rig.contactShadow.visible = false;
        studioFloor.visible = false;
      } else {
        scene.background = customBg;
        scene.fog = new THREE.FogExp2(customBg.getHex(), 0.042);
        renderer.setClearColor(customBg, 1);
        rig.contactShadow.visible = true;
        studioFloor.visible = true;
      }
    };

    useEffect(() => {
      backdropRef.current = backdrop;
      bgColorRef.current = backgroundColorHex || DEFAULT_BG_COLOR;
      if (
        rendererRef.current &&
        sceneRef.current &&
        rigRef.current &&
        studioFloorRef.current &&
        !isRecordingRef.current
      ) {
        applyBackdropToScene(
          backdrop,
          rendererRef.current,
          sceneRef.current,
          rigRef.current,
          studioFloorRef.current
        );
      }
    }, [backdrop, backgroundColorHex]);

    const snapDoorsToState = (
      rig: AstraStationRig,
      states: DoorStateMap,
      allowDoorGlow = true
    ) => {
      (Object.keys(rig.parts) as DoorPartId[]).forEach((id) => {
        const part: AnimatedPartRig = rig.parts[id];
        const openVal = states[id] ? 1 : 0;
        part.currentProgress = openVal;
        const angle = THREE.MathUtils.lerp(
          part.closedAngle,
          part.openAngle,
          openVal
        );
        if (part.axis === 'x') part.pivot.rotation.x = angle;
        else part.pivot.rotation.y = angle;
        const glowAmt = allowDoorGlow ? openVal : 0;
        part.glow.setIntensity(glowAmt);
        part.interiorLight.intensity = glowAmt * part.baseLightIntensity;
      });
    };

    const getDoorTargetsForGordels = (
      style: SeatbeltZoomStyleId,
      seats: UnfastenedSeatMap,
      openFactor = 1
    ): DoorStateMap => {
      const closed = createSingleDoorState(null);
      const anyUnfastened = SEAT_PRESETS.some((s) => seats[s.id]);
      if (style !== 'door-open-zoom' || !anyUnfastened || openFactor <= 0.05) {
        return closed;
      }
      const side = getSeatbeltDoorSide(seats);
      if (side === 1) {
        return { ...closed, linksvoor: true, linksachter: true };
      }
      return { ...closed, rechtsvoor: true, rechtsachter: true };
    };

    // Single seamless video recording routine (supports BOTH Deuren 360° loop & Gordels deep 60fps zoom-in!)
    const recordSingleVideo = async (
      config: VideoExportConfig,
      fileSlug: string,
      overrideDoors?: DoorStateMap,
      batchMeta?: { index: number; total: number }
    ): Promise<void> => {
      const renderer = rendererRef.current;
      const scene = sceneRef.current;
      const camera = cameraRef.current;
      const controls = controlsRef.current;
      const rig = rigRef.current;
      const studioFloor = studioFloorRef.current;
      const mount = mountRef.current;

      if (
        !renderer ||
        !scene ||
        !camera ||
        !controls ||
        !rig ||
        !studioFloor ||
        !mount
      ) {
        throw new Error('3D-viewport is nog niet gereed.');
      }

      if (typeof MediaRecorder === 'undefined') {
        throw new Error(
          'Video-opname (MediaRecorder) wordt niet ondersteund door deze browser.'
        );
      }

      const resOption =
        VIDEO_RESOLUTIONS.find((r) => r.id === config.resolution) ??
        VIDEO_RESOLUTIONS[0];
      const { mimeType, ext } = pickBestVideoMimeType();

      const isSeatbeltRecording =
        sceneModeRef.current === 'gordels' && !overrideDoors;

      const prevWidth = mount.clientWidth || window.innerWidth;
      const prevHeight = mount.clientHeight || window.innerHeight;
      const prevPixelRatio = renderer.getPixelRatio();
      const prevBackdrop = backdropRef.current;
      const prevTurnY = rig.turntable.rotation.y;
      const prevCamPos = camera.position.clone();
      const prevTarget = controls.target.clone();
      const prevReveal = cabinRevealRef.current;
      const prevDoorsSnapshot: DoorStateMap = { ...doorStatesRef.current };

      isRecordingRef.current = true;
      controls.enabled = false;

      try {
        renderer.setPixelRatio(1);
        renderer.setSize(resOption.width, resOption.height, false);
        camera.aspect = resOption.width / resOption.height;
        camera.updateProjectionMatrix();

        applyBackdropToScene(
          config.backdrop,
          renderer,
          scene,
          rig,
          studioFloor
        );

        const zoomStyle = seatbeltZoomStyleRef.current;
        const seatsSnapshot = { ...unfastenedSeatsRef.current };
        const choreo = computeSeatbeltChoreography(zoomStyle, seatsSnapshot);
        const startAngle = isSeatbeltRecording ? 0 : prevTurnY;

        if (isSeatbeltRecording) {
          rig.turntable.rotation.y = 0;
          rig.setCabinReveal(0);
          snapDoorsToState(rig, createSingleDoorState(null), false);
          camera.position.copy(choreo.startPos);
          camera.lookAt(choreo.startTarget);
          SEAT_PRESETS.forEach((s) => {
            rig.seatbelts.updateSeat(
              s.id,
              seatsSnapshot[s.id] ? 1 : 0,
              0,
              0
            );
          });
        } else {
          rig.setCabinReveal(0);
          snapDoorsToState(rig, overrideDoors ?? doorStatesRef.current, true);
          rig.turntable.rotation.y = startAngle;
          (Object.values(rig.parts) as AnimatedPartRig[]).forEach((p) => {
            p.glow.setPhase(0);
          });
          SEAT_PRESETS.forEach((s) => {
            rig.seatbelts.updateSeat(s.id, 0, 0, 0);
          });
        }

        renderer.render(scene, camera);

        const stream = renderer.domElement.captureStream(config.fps);
        const recorderOptions: MediaRecorderOptions = {
          videoBitsPerSecond: resOption.bitrate,
        };
        if (mimeType) {
          recorderOptions.mimeType = mimeType;
        }

        const recorder = new MediaRecorder(stream, recorderOptions);
        const chunks: BlobPart[] = [];
        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) {
            chunks.push(ev.data);
          }
        };

        const stoppedPromise = new Promise<Blob>((resolve, reject) => {
          recorder.onstop = () => {
            const blob = new Blob(chunks, {
              type: mimeType || 'video/webm',
            });
            resolve(blob);
          };
          recorder.onerror = () => {
            reject(new Error('Fout tijdens het opnemen van de video.'));
          };
        });

        recorder.start(250);

        const durationMs = config.durationSec * 1000;
        const startTime = performance.now();
        const glowCyclesPerLoop = Math.max(
          3,
          Math.round(config.durationSec / 2.6)
        );

        const tempPos = new THREE.Vector3();
        const tempTarget = new THREE.Vector3();

        await new Promise<void>((resolve) => {
          const stepRecord = () => {
            if (cancelRecordRef.current) {
              resolve();
              return;
            }
            const elapsed = performance.now() - startTime;
            const t = Math.min(1, elapsed / durationMs);
            const phase = t * glowCyclesPerLoop;

            if (isSeatbeltRecording) {
              let zoomProgress = 0;
              let holdDrift = 0;

              if (choreo.isIdle) {
                zoomProgress = 0;
              } else if (t < 0.12) {
                zoomProgress = 0;
              } else if (t < 0.34) {
                zoomProgress = easeInOutQuint((t - 0.12) / 0.22);
              } else if (t < 0.82) {
                zoomProgress = 1;
                const holdU = (t - 0.34) / 0.48;
                holdDrift = Math.sin(holdU * Math.PI * 2) * 0.14;
              } else {
                zoomProgress = 1 - easeInOutQuint((t - 0.82) / 0.18);
              }

              evalQuadBezier(
                tempPos,
                choreo.startPos,
                choreo.midPos,
                choreo.endPos,
                zoomProgress
              );
              tempPos.x += holdDrift;
              tempTarget.lerpVectors(
                choreo.startTarget,
                choreo.endTarget,
                zoomProgress
              );
              camera.position.copy(tempPos);
              camera.lookAt(tempTarget);

              const reveal = choreo.isIdle
                ? 0
                : THREE.MathUtils.smoothstep(zoomProgress, 0.26, 0.82);
              rig.setCabinReveal(reveal);

              const targetDoorMap = getDoorTargetsForGordels(
                zoomStyle,
                seatsSnapshot,
                zoomProgress
              );
              const doorOpenAmt =
                zoomStyle === 'door-open-zoom'
                  ? THREE.MathUtils.smoothstep(zoomProgress, 0.08, 0.72)
                  : 0;

              (Object.keys(rig.parts) as DoorPartId[]).forEach((id) => {
                const part = rig.parts[id];
                const p = targetDoorMap[id] ? doorOpenAmt : 0;
                part.currentProgress = p;
                const angle = THREE.MathUtils.lerp(
                  part.closedAngle,
                  part.openAngle,
                  p
                );
                if (part.axis === 'x') part.pivot.rotation.x = angle;
                else part.pivot.rotation.y = angle;
                part.glow.setIntensity(0);
                part.interiorLight.intensity = 0;
              });

              SEAT_PRESETS.forEach((s) => {
                rig.seatbelts.updateSeat(
                  s.id,
                  seatsSnapshot[s.id] ? 1 : 0,
                  phase,
                  reveal
                );
              });
            } else {
              rig.turntable.rotation.y = startAngle + t * Math.PI * 2;
              (Object.values(rig.parts) as AnimatedPartRig[]).forEach((part) => {
                part.glow.setPhase(phase);
              });
            }

            renderer.render(scene, camera);

            onExportProgress({
              active: true,
              progress: t,
              label: isSeatbeltRecording
                ? `${fileSlug} · ${resOption.id.toUpperCase()} · Gordel-inzoom`
                : `${fileSlug} · ${resOption.id.toUpperCase()} (${Math.round(
                    t * 360
                  )}°)`,
              batchIndex: batchMeta?.index,
              batchTotal: batchMeta?.total,
            });

            if (t >= 1) {
              resolve();
            } else {
              requestAnimationFrame(stepRecord);
            }
          };
          requestAnimationFrame(stepRecord);
        });

        if (recorder.state !== 'inactive') {
          recorder.stop();
        }
        stream.getTracks().forEach((tr) => tr.stop());

        const videoBlob = await stoppedPromise;

        if (!cancelRecordRef.current && videoBlob.size > 0) {
          const cleanPlate = (plateTextRef.current.trim() || 'MAXIMUS')
            .toUpperCase()
            .replace(/[^A-Z0-9-]/g, '');
          const resTag =
            config.resolution === '4k'
              ? '4K'
              : config.resolution === '1080p'
                ? '1080p'
                : '1080x1080';
          const suffix = isSeatbeltRecording ? 'gordels-zoom' : '360loop';
          const filename = `astra-j-station-${cleanPlate}-${fileSlug}-${resTag}-${suffix}.${ext}`;
          downloadBlob(videoBlob, filename);
        }
      } finally {
        renderer.setPixelRatio(prevPixelRatio);
        renderer.setSize(prevWidth, prevHeight, false);
        camera.aspect = prevWidth / prevHeight;
        camera.updateProjectionMatrix();
        camera.position.copy(prevCamPos);
        controls.target.copy(prevTarget);
        controls.update();
        rig.turntable.rotation.y = prevTurnY;
        cabinRevealRef.current = prevReveal;
        rig.setCabinReveal(prevReveal);
        applyBackdropToScene(prevBackdrop, renderer, scene, rig, studioFloor);
        if (!isSeatbeltRecording) {
          snapDoorsToState(rig, prevDoorsSnapshot, true);
        }
        controls.enabled = true;
        isRecordingRef.current = false;
      }
    };

    useImperativeHandle(ref, () => ({
      setCameraPreset(preset: CameraPresetId) {
        seatbeltIntroRef.current.active = false;
        const cfg = CAMERA_PRESETS[preset];
        cameraTransitionRef.current = {
          active: true,
          pos: new THREE.Vector3(...cfg.pos),
          target: new THREE.Vector3(...cfg.target),
          lambda: 5.8,
        };
      },

      replaySeatbeltZoom() {
        triggerSeatbeltIntroDive(
          seatbeltZoomStyleRef.current,
          unfastenedSeatsRef.current,
          true
        );
      },

      cancelExport() {
        cancelRecordRef.current = true;
      },

      async exportCurrentLoopVideo(config: VideoExportConfig, fileSlug: string) {
        if (isRecordingRef.current) return;
        cancelRecordRef.current = false;
        onExportError(null);
        try {
          await recordSingleVideo(config, fileSlug);
        } catch (err) {
          onExportError(
            err instanceof Error
              ? err.message
              : 'Video-export mislukt. Probeer 1080p of Chrome/Edge.'
          );
        } finally {
          onExportProgress({ active: false, progress: 0, label: '' });
        }
      },

      async exportAllSixVideos(config: VideoExportConfig) {
        if (isRecordingRef.current) return;
        cancelRecordRef.current = false;
        onExportError(null);
        try {
          for (let i = 0; i < DOOR_PRESETS.length; i++) {
            if (cancelRecordRef.current) break;
            const preset = DOOR_PRESETS[i];
            await recordSingleVideo(
              config,
              preset.fileSlug,
              createSingleDoorState(preset.id),
              { index: i + 1, total: DOOR_PRESETS.length }
            );
            await new Promise((r) => window.setTimeout(r, 350));
          }
        } catch (err) {
          onExportError(
            err instanceof Error
              ? err.message
              : 'Batch video-export onderbroken.'
          );
        } finally {
          onExportProgress({ active: false, progress: 0, label: '' });
        }
      },

      async exportPngSnapshot(config: VideoExportConfig, fileSlug: string) {
        const renderer = rendererRef.current;
        const scene = sceneRef.current;
        const camera = cameraRef.current;
        const rig = rigRef.current;
        const studioFloor = studioFloorRef.current;
        const mount = mountRef.current;

        if (!renderer || !scene || !camera || !rig || !studioFloor || !mount) {
          return;
        }
        onExportError(null);

        const resOption =
          VIDEO_RESOLUTIONS.find((r) => r.id === config.resolution) ??
          VIDEO_RESOLUTIONS[0];
        const prevWidth = mount.clientWidth || window.innerWidth;
        const prevHeight = mount.clientHeight || window.innerHeight;
        const prevPixelRatio = renderer.getPixelRatio();
        const prevBackdrop = backdropRef.current;

        try {
          renderer.setPixelRatio(1);
          renderer.setSize(resOption.width, resOption.height, false);
          camera.aspect = resOption.width / resOption.height;
          camera.updateProjectionMatrix();
          applyBackdropToScene(
            config.backdrop,
            renderer,
            scene,
            rig,
            studioFloor
          );
          renderer.render(scene, camera);

          await new Promise<void>((resolve, reject) => {
            renderer.domElement.toBlob((blob) => {
              if (!blob) {
                reject(new Error('PNG-snapshot mislukt'));
                return;
              }
              const cleanPlate = (plateTextRef.current.trim() || 'MAXIMUS')
                .toUpperCase()
                .replace(/[^A-Z0-9-]/g, '');
              downloadBlob(
                blob,
                `astra-j-station-${cleanPlate}-${fileSlug}-${resOption.width}x${resOption.height}.png`
              );
              resolve();
            }, 'image/png');
          });
        } catch (err) {
          onExportError(
            err instanceof Error ? err.message : 'PNG-snapshot mislukt.'
          );
        } finally {
          renderer.setPixelRatio(prevPixelRatio);
          renderer.setSize(prevWidth, prevHeight, false);
          camera.aspect = prevWidth / prevHeight;
          camera.updateProjectionMatrix();
          applyBackdropToScene(prevBackdrop, renderer, scene, rig, studioFloor);
        }
      },
    }));

    // Mount Three.js scene ONCE
    useEffect(() => {
      const mount = mountRef.current;
      if (!mount) return;

      const isSoftwareGl = detectSoftwareWebGL();
      isSoftwareGlRef.current = isSoftwareGl;

      let renderer: THREE.WebGLRenderer;
      try {
        renderer = new THREE.WebGLRenderer({
          antialias: !isSoftwareGl,
          alpha: true,
          premultipliedAlpha: false,
          preserveDrawingBuffer: false,
          powerPreference: 'high-performance',
        });
      } catch {
        setWebglUnavailable(true);
        return;
      }

      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.18;
      renderer.setPixelRatio(
        isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2)
      );
      renderer.shadowMap.enabled = !isSoftwareGl;
      renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      renderer.domElement.style.width = '100%';
      renderer.domElement.style.height = '100%';
      renderer.domElement.style.display = 'block';

      const initW = mount.clientWidth || window.innerWidth;
      const initH = mount.clientHeight || window.innerHeight;
      renderer.setSize(initW, initH, false);
      mount.innerHTML = '';
      mount.appendChild(renderer.domElement);
      rendererRef.current = renderer;

      const scene = new THREE.Scene();
      sceneRef.current = scene;

      const pmremGenerator = new THREE.PMREMGenerator(renderer);
      const studioEnvScene = createAutomotiveStudioScene();
      const envRT = pmremGenerator.fromScene(studioEnvScene, 0.03);
      scene.environment = envRT.texture;
      studioEnvScene.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          (obj as THREE.Mesh).geometry.dispose();
          ((obj as THREE.Mesh).material as THREE.Material).dispose();
        }
      });
      pmremGenerator.dispose();

      // Tight near plane (0.04m) so ultra-deep cabin zooms NEVER clip interior headrests or dashboard!
      const camera = new THREE.PerspectiveCamera(34, initW / initH, 0.04, 60);
      camera.position.set(...CAMERA_PRESETS.hero.pos);
      cameraRef.current = camera;

      // OrbitControls
      const controls = new OrbitControls(camera, renderer.domElement);
      controls.target.set(...CAMERA_PRESETS.hero.target);
      controls.enableDamping = !isSoftwareGl;
      controls.dampingFactor = 0.075;
      controls.enablePan = false;
      controls.minDistance = sceneModeRef.current === 'gordels' ? 0.72 : 3.6;
      controls.maxDistance = 12.5;
      controls.minPolarAngle = 0.06;
      controls.maxPolarAngle = Math.PI / 2 - 0.03;
      controls.update();
      controlsRef.current = controls;

      const onControlStart = () => {
        cameraTransitionRef.current.active = false;
        seatbeltIntroRef.current.active = false;
      };
      controls.addEventListener('start', onControlStart);

      // Balanced 3-Point Automotive Studio Lighting Rig
      const hemi = new THREE.HemisphereLight(0xdbeafe, 0x1e2430, 0.72);
      scene.add(hemi);

      const keyLight = new THREE.DirectionalLight(0xfff5e4, 2.35);
      keyLight.position.set(5.5, 7.5, 5.2);
      keyLight.castShadow = !isSoftwareGl;
      keyLight.shadow.mapSize.set(1024, 1024);
      keyLight.shadow.camera.near = 1;
      keyLight.shadow.camera.far = 22;
      keyLight.shadow.camera.left = -4.2;
      keyLight.shadow.camera.right = 4.2;
      keyLight.shadow.camera.top = 4.2;
      keyLight.shadow.camera.bottom = -4.2;
      keyLight.shadow.bias = -0.0005;
      keyLight.shadow.normalBias = 0.02;
      scene.add(keyLight);

      const rimLight = new THREE.DirectionalLight(0xc7e0ff, 1.85);
      rimLight.position.set(-5.8, 4.2, -5.5);
      scene.add(rimLight);

      const fillLight = new THREE.DirectionalLight(0xe2e8f0, 0.85);
      fillLight.position.set(-4.5, 2.5, 4.0);
      scene.add(fillLight);

      if (!isSoftwareGl) {
        RectAreaLightUniformsLib.init();
        const topSoftbox = new THREE.RectAreaLight(0xffffff, 2.6, 5.2, 2.4);
        topSoftbox.position.set(0, 4.4, 0.2);
        topSoftbox.lookAt(0, 0.8, 0);
        scene.add(topSoftbox);

        const sideSoftbox = new THREE.RectAreaLight(0xdbeafe, 1.9, 4.4, 1.1);
        sideSoftbox.position.set(4.2, 1.8, 0.5);
        sideSoftbox.lookAt(0, 0.75, 0);
        scene.add(sideSoftbox);
      }

      const floorGeo = new THREE.CircleGeometry(14, 64);
      const floorMat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(floorColorRef.current),
        roughness: 0.42,
        metalness: 0.25,
      });
      const studioFloor = new THREE.Mesh(floorGeo, floorMat);
      studioFloor.rotation.x = -Math.PI / 2;
      studioFloor.position.y = -0.002;
      studioFloor.receiveShadow = true;
      scene.add(studioFloor);
      studioFloorRef.current = studioFloor;

      const maxAniso = renderer.capabilities.getMaxAnisotropy();
      lastAppliedCarColorRef.current = carColorRef.current;
      const rig = buildAstraStation(
        maxAniso,
        plateTextRef.current,
        carColorRef.current
      );
      scene.add(rig.root);
      rigRef.current = rig;

      rig.updateGlowColors(
        glowColorRef.current,
        deriveGlowSecondaryHex(glowColorRef.current)
      );
      applyBackdropToScene(
        backdropRef.current,
        renderer,
        scene,
        rig,
        studioFloor
      );

      mountedOnceRef.current = true;

      if (sceneModeRef.current === 'gordels') {
        triggerSeatbeltIntroDive(
          seatbeltZoomStyleRef.current,
          unfastenedSeatsRef.current,
          true
        );
      }

      if (!isSoftwareGl) {
        renderer.compile(scene, camera);
      }

      // Direct 3D click-to-toggle on any of the 5 seats in Gordels mode
      let downX = 0;
      let downY = 0;
      let lastHoverCheck = 0;

      const pickSeatAtClientXY = (
        clientX: number,
        clientY: number
      ): SeatId | null => {
        if (sceneModeRef.current !== 'gordels' || isRecordingRef.current) {
          return null;
        }
        const rect = renderer.domElement.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        _pointerNdc.set(
          ((clientX - rect.left) / rect.width) * 2 - 1,
          -((clientY - rect.top) / rect.height) * 2 + 1
        );
        _raycaster.setFromCamera(_pointerNdc, camera);
        const hits = _raycaster.intersectObjects(rig.seatbelts.hitProxies, false);
        if (hits.length > 0) {
          const seatId = hits[0].object.userData.seatId as SeatId | undefined;
          return seatId ?? null;
        }
        return null;
      };

      const onPointerDown = (e: PointerEvent) => {
        downX = e.clientX;
        downY = e.clientY;
      };

      const onPointerUp = (e: PointerEvent) => {
        const dist = Math.hypot(e.clientX - downX, e.clientY - downY);
        if (dist > 6) return;
        const hitSeat = pickSeatAtClientXY(e.clientX, e.clientY);
        if (hitSeat) {
          onToggleSeatRef.current?.(hitSeat);
        }
      };

      const onPointerMove = (e: PointerEvent) => {
        if (sceneModeRef.current !== 'gordels') {
          renderer.domElement.style.cursor = 'grab';
          return;
        }
        const now = performance.now();
        if (now - lastHoverCheck < 65) return;
        lastHoverCheck = now;
        const hitSeat = pickSeatAtClientXY(e.clientX, e.clientY);
        renderer.domElement.style.cursor = hitSeat ? 'pointer' : 'grab';
      };

      renderer.domElement.addEventListener('pointerdown', onPointerDown);
      renderer.domElement.addEventListener('pointerup', onPointerUp);
      renderer.domElement.addEventListener('pointermove', onPointerMove);

      const onContextLost = (e: Event) => {
        e.preventDefault();
      };
      renderer.domElement.addEventListener('webglcontextlost', onContextLost);

      const resizeObserver = new ResizeObserver(() => {
        if (isRecordingRef.current || !mount) return;
        const w = mount.clientWidth;
        const h = mount.clientHeight;
        if (w > 0 && h > 0) {
          camera.aspect = w / h;
          camera.updateProjectionMatrix();
          renderer.setSize(w, h, false);
        }
      });
      resizeObserver.observe(mount);

      let frameId = 0;
      let disposed = false;
      let lastTime = performance.now();
      let glowPhase = 0;

      const afterDraw = (cb: () => void) => {
        const gl = renderer.getContext() as WebGL2RenderingContext;
        const sync = gl.fenceSync?.(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush();
        const poll = () => {
          if (disposed) return;
          const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
          if (state === gl.UNSIGNALED) {
            frameId = window.setTimeout(poll, 5);
          } else {
            if (sync) gl.deleteSync(sync);
            frameId = window.setTimeout(cb, 80);
          }
        };
        frameId = window.setTimeout(poll, 5);
      };

      const tick = () => {
        if (disposed) return;

        const now = performance.now();
        // Smooth 60fps delta clamping so animations never jump after tab switches
        const dt = Math.min(isSoftwareGl ? 0.05 : 0.033, (now - lastTime) / 1000);
        lastTime = now;

        if (!isRecordingRef.current) {
          const isGordels = sceneModeRef.current === 'gordels';
          const dur = Math.max(2, loopDurationRef.current);
          const seatsTarget = unfastenedSeatsRef.current;
          const anyUnfastened = SEAT_PRESETS.some((s) => seatsTarget[s.id]);

          // 1. Turntable rotation: 360° spin in Deuren mode; crisp 0° alignment in Gordels mode
          if (isGordels) {
            let curY = rig.turntable.rotation.y % (Math.PI * 2);
            if (curY > Math.PI) curY -= Math.PI * 2;
            if (curY < -Math.PI) curY += Math.PI * 2;
            rig.turntable.rotation.y = THREE.MathUtils.damp(curY, 0, 7.5, dt);
          } else if (autoSpinRef.current) {
            rig.turntable.rotation.y =
              (rig.turntable.rotation.y + (Math.PI * 2 * dt) / dur) %
              (Math.PI * 2);
          }

          // 2. Calm, ultra-clean running glow rhythm
          const glowSpeed = isGordels
            ? 0.42
            : Math.max(2, Math.round(dur / 4)) / dur;
          glowPhase += glowSpeed * dt;

          // 3. Silky 60fps Exterior -> Deep Cabin Bezier Dive Choreography
          let targetReveal = isGordels && anyUnfastened ? 1 : 0;
          const intro = seatbeltIntroRef.current;

          if (isGordels && intro.active && !intro.isIdle) {
            intro.elapsed += dt;
            const holdBeat = 0.34; // Clean exterior establishing beat
            const diveDur = 1.18;  // Silky 60fps quintic-eased deep dive into cabin

            if (intro.elapsed < holdBeat) {
              camera.position.copy(intro.startPos);
              controls.target.copy(intro.startTarget);
              targetReveal = 0;
            } else {
              const u = Math.min(1, (intro.elapsed - holdBeat) / diveDur);
              const eased = easeInOutQuint(u);
              evalQuadBezier(
                _camGoalPos,
                intro.startPos,
                intro.midPos,
                intro.endPos,
                eased
              );
              _camGoalTarget.lerpVectors(
                intro.startTarget,
                intro.endTarget,
                easeOutQuart(u)
              );
              camera.position.copy(_camGoalPos);
              controls.target.copy(_camGoalTarget);

              // Roof dissolves cleanly as camera glides over the windshield
              targetReveal = THREE.MathUtils.smoothstep(eased, 0.25, 0.80);

              if (u >= 1) {
                intro.active = false;
              }
            }
          }

          // Smooth panoramic X-Ray roof reveal (closes 100% seamlessly in Idle / Deuren!)
          cabinRevealRef.current = THREE.MathUtils.damp(
            cabinRevealRef.current,
            targetReveal,
            7.2,
            dt
          );
          rig.setCabinReveal(cabinRevealRef.current);

          // 4. Door / Hood / Tailgate kinematics
          const activeDoorTargets = isGordels
            ? getDoorTargetsForGordels(
                seatbeltZoomStyleRef.current,
                seatsTarget,
                intro.active
                  ? THREE.MathUtils.smoothstep(intro.elapsed, 0.32, 0.85)
                  : 1
              )
            : doorStatesRef.current;

          const doorLambda = isGordels ? 7.4 : 3.8;
          (Object.keys(rig.parts) as DoorPartId[]).forEach((id) => {
            const part = rig.parts[id];
            const goal = activeDoorTargets[id] ? 1 : 0;
            part.currentProgress = THREE.MathUtils.damp(
              part.currentProgress,
              goal,
              doorLambda,
              dt
            );
            const p = part.currentProgress;
            const angle = THREE.MathUtils.lerp(
              part.closedAngle,
              part.openAngle,
              p
            );
            if (part.axis === 'x') part.pivot.rotation.x = angle;
            else part.pivot.rotation.y = angle;

            const glowStrength = isGordels
              ? 0
              : THREE.MathUtils.smoothstep(p, 0.04, 0.55);
            part.glow.setIntensity(glowStrength);
            part.glow.setPhase(glowPhase);

            const pulse = 0.8 + 0.2 * Math.sin(glowPhase * Math.PI * 2);
            part.interiorLight.intensity =
              glowStrength * part.baseLightIntensity * pulse;
          });

          // 5. All 5 3D Seatbelt Glows (clean smooth ramp)
          SEAT_PRESETS.forEach((s) => {
            const seatRig = rig.seatbelts.seats[s.id];
            const goalAlert = isGordels && seatsTarget[s.id] ? 1 : 0;
            const nextAlert = THREE.MathUtils.damp(
              seatRig.currentAlert,
              goalAlert,
              8.0,
              dt
            );
            rig.seatbelts.updateSeat(
              s.id,
              nextAlert,
              glowPhase,
              cabinRevealRef.current
            );
          });

          // 6. Silky 60fps Dynamic Re-Framing & Camera Preset Glide
          if (cameraTransitionRef.current.active) {
            _camGoalPos.copy(cameraTransitionRef.current.pos);
            _camGoalTarget.copy(cameraTransitionRef.current.target);
            const k = 1 - Math.exp(-cameraTransitionRef.current.lambda * dt);
            camera.position.lerp(_camGoalPos, k);
            controls.target.lerp(_camGoalTarget, k);
            if (
              camera.position.distanceTo(_camGoalPos) < 0.008 &&
              controls.target.distanceTo(_camGoalTarget) < 0.008
            ) {
              camera.position.copy(_camGoalPos);
              controls.target.copy(_camGoalTarget);
              cameraTransitionRef.current.active = false;
            }
          }

          controls.update();
          renderer.render(scene, camera);
        }

        if (isSoftwareGl) {
          afterDraw(tick);
        } else {
          frameId = requestAnimationFrame(tick);
        }
      };

      frameId = requestAnimationFrame(tick);

      return () => {
        disposed = true;
        mountedOnceRef.current = false;
        cancelAnimationFrame(frameId);
        clearTimeout(frameId);
        resizeObserver.disconnect();
        controls.removeEventListener('start', onControlStart);
        controls.dispose();
        renderer.domElement.removeEventListener('pointerdown', onPointerDown);
        renderer.domElement.removeEventListener('pointerup', onPointerUp);
        renderer.domElement.removeEventListener('pointermove', onPointerMove);
        renderer.domElement.removeEventListener(
          'webglcontextlost',
          onContextLost
        );
        rig.dispose();
        floorGeo.dispose();
        floorMat.dispose();
        envRT.dispose();
        renderer.dispose();
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    if (webglUnavailable) {
      return (
        <div className="w-full h-full flex items-center justify-center bg-[#0B0E14] text-slate-300 p-8 text-center">
          <div className="max-w-md space-y-2">
            <h2 className="font-display text-xl font-semibold text-white">
              WebGL 3D-weergave niet beschikbaar
            </h2>
            <p className="text-sm text-slate-400">
              Schakel hardwareversnelling in je browser in om de 3D Opel Astra J
              Sports Tourer en 4K video-export te gebruiken.
            </p>
          </div>
        </div>
      );
    }

    return (
      <div
        className={`relative w-full h-full overflow-hidden ${
          backdrop === 'transparent' ? 'bg-checker-dark' : ''
        }`}
      >
        <div ref={mountRef} className="w-full h-full" />
      </div>
    );
  }
);
