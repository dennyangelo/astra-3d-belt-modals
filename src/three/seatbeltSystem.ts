import * as THREE from 'three';
import { SeatId } from './carTypes';
import {
  createRunningGlowMaterials,
  RunningGlowMaterialPair,
} from './glowShader';

export interface SeatbeltRigItem {
  id: SeatId;
  center: THREE.Vector3;
  group: THREE.Group;
  hitProxy: THREE.Mesh;
  glow: RunningGlowMaterialPair;
  seatLight: THREE.PointLight;
  buckleLatchGroup: THREE.Group;
  buckleStatusMat: THREE.MeshStandardMaterial;
  currentAlert: number;
  latchedPos: THREE.Vector3;
  unlatchedPos: THREE.Vector3;
}

export interface SeatbeltSystemRig {
  group: THREE.Group;
  seats: Record<SeatId, SeatbeltRigItem>;
  hitProxies: THREE.Mesh[];
  setColors: (primaryHex: string, secondaryHex: string) => void;
  updateSeat: (
    id: SeatId,
    alertAmount: number,
    phaseCycles: number,
    sceneBoost: number
  ) => void;
  dispose: () => void;
}

/**
 * Builds a flat woven-ribbon geometry following a 3D spline so each seatbelt strap
 * drapes cleanly across the 3D sculpted black cloth ribs and bolsters.
 */
function buildBeltRibbonGeometry(
  curve: THREE.CatmullRomCurve3,
  width: number,
  thickness: number,
  segments: number,
  surfaceNormalHint: THREE.Vector3
): THREE.BufferGeometry {
  const pts = curve.getSpacedPoints(segments);
  const tangents: THREE.Vector3[] = [];
  for (let i = 0; i <= segments; i++) {
    tangents.push(curve.getTangent(i / segments).normalize());
  }

  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const sideVec = new THREE.Vector3();
  const upVec = new THREE.Vector3();
  const hw = width * 0.5;
  const ht = thickness * 0.5;

  for (let i = 0; i <= segments; i++) {
    const t = tangents[i];
    upVec
      .copy(surfaceNormalHint)
      .addScaledVector(t, -surfaceNormalHint.dot(t));
    if (upVec.lengthSq() < 1e-4) {
      upVec.set(0, 1, 0);
    } else {
      upVec.normalize();
    }
    sideVec.crossVectors(upVec, t).normalize();

    const p = pts[i];
    const u = i / segments;

    const c0 = p.clone().addScaledVector(sideVec, -hw).addScaledVector(upVec, ht);
    const c1 = p.clone().addScaledVector(sideVec, hw).addScaledVector(upVec, ht);
    const c2 = p.clone().addScaledVector(sideVec, hw).addScaledVector(upVec, -ht);
    const c3 = p.clone().addScaledVector(sideVec, -hw).addScaledVector(upVec, -ht);

    positions.push(
      c0.x, c0.y, c0.z,
      c1.x, c1.y, c1.z,
      c2.x, c2.y, c2.z,
      c3.x, c3.y, c3.z
    );
    uvs.push(u, 0, u, 1, u, 1, u, 0);

    if (i < segments) {
      const a = i * 4;
      const b = (i + 1) * 4;
      indices.push(a + 0, b + 0, b + 1, a + 0, b + 1, a + 1);
      indices.push(a + 1, b + 1, b + 2, a + 1, b + 2, a + 2);
      indices.push(a + 2, b + 2, b + 3, a + 2, b + 3, a + 3);
      indices.push(a + 3, b + 3, b + 0, a + 3, b + 0, a + 0);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

function frontBackWorld(
  sx: number,
  xLocal: number,
  yLocal: number,
  zLocal: number
): THREE.Vector3 {
  const cosA = Math.cos(-0.22);
  const sinA = Math.sin(-0.22);
  return new THREE.Vector3(
    sx + xLocal,
    0.43 + yLocal * cosA - zLocal * sinA,
    -0.10 + yLocal * sinA + zLocal * cosA
  );
}

function rearBackWorld(
  xWorld: number,
  yLocal: number,
  zLocal: number
): THREE.Vector3 {
  const cosA = Math.cos(-0.24);
  const sinA = Math.sin(-0.24);
  return new THREE.Vector3(
    xWorld,
    0.65 + yLocal * cosA - zLocal * sinA,
    -0.955 + yLocal * sinA + zLocal * cosA
  );
}

interface SeatGeometrySpec {
  id: SeatId;
  center: THREE.Vector3;
  hitBoxSize: [number, number, number];
  hitBoxPos: THREE.Vector3;
  lightPos: THREE.Vector3;
  shoulderBeltPts: THREE.Vector3[];
  lapBeltPts: THREE.Vector3[];
  outlineLoopPts: THREE.Vector3[];
  bucklePos: THREE.Vector3;
  unlatchOffset: THREE.Vector3;
}

function createFiveSeatSpecs(): SeatGeometrySpec[] {
  const specs: SeatGeometrySpec[] = [];

  // 1 & 2. FRONT SEATS: Bestuurder (+0.35) & Bijrijder (-0.35)
  const frontDefs: Array<{ id: SeatId; sx: number; side: 1 | -1 }> = [
    { id: 'bestuurder', sx: 0.35, side: 1 },
    { id: 'bijrijder', sx: -0.35, side: -1 },
  ];

  for (const f of frontDefs) {
    const s = f.side;
    const sx = f.sx;

    const shoulderBeltPts = [
      frontBackWorld(sx, s * 0.19, 0.49, 0.054),
      frontBackWorld(sx, s * 0.14, 0.42, 0.075),
      frontBackWorld(sx, s * 0.05, 0.30, 0.078),
      frontBackWorld(sx, -s * 0.045, 0.17, 0.078),
      frontBackWorld(sx, -s * 0.14, 0.06, 0.072),
      new THREE.Vector3(sx - s * 0.195, 0.468, -0.012),
    ];

    const lapBeltPts = [
      new THREE.Vector3(sx - s * 0.195, 0.468, -0.012),
      new THREE.Vector3(sx - s * 0.10, 0.468, 0.068),
      new THREE.Vector3(sx, 0.467, 0.092),
      new THREE.Vector3(sx + s * 0.11, 0.468, 0.066),
      new THREE.Vector3(sx + s * 0.205, 0.458, -0.008),
    ];

    // Sleek, tight ambient seat-piping contour tracing cleanly along the sport bolsters
    const outlineLoopPts = [
      frontBackWorld(sx, -0.185, 0.495, 0.064),
      frontBackWorld(sx, 0.0, 0.518, 0.062),
      frontBackWorld(sx, 0.185, 0.495, 0.064),
      frontBackWorld(sx, 0.218, 0.27, 0.068),
      frontBackWorld(sx, 0.215, 0.04, 0.064),
      new THREE.Vector3(sx + 0.218, 0.462, 0.105),
      new THREE.Vector3(sx + 0.195, 0.462, 0.295),
      new THREE.Vector3(sx, 0.462, 0.312),
      new THREE.Vector3(sx - 0.195, 0.462, 0.295),
      new THREE.Vector3(sx - 0.218, 0.462, 0.105),
      frontBackWorld(sx, -0.215, 0.04, 0.064),
      frontBackWorld(sx, -0.218, 0.27, 0.068),
    ];

    specs.push({
      id: f.id,
      center: new THREE.Vector3(sx, 0.62, -0.02),
      hitBoxSize: [0.48, 0.72, 0.62],
      hitBoxPos: new THREE.Vector3(sx, 0.66, 0.02),
      lightPos: new THREE.Vector3(sx, 0.72, 0.16),
      shoulderBeltPts,
      lapBeltPts,
      outlineLoopPts,
      bucklePos: new THREE.Vector3(sx - s * 0.202, 0.468, -0.012),
      unlatchOffset: new THREE.Vector3(s * 0.048, 0.048, -0.024),
    });
  }

  // 3, 4, 5. REAR SEATS: Linksachter (+0.385), Middenachter (0.0), Rechtsachter (-0.385)
  const rearDefs: Array<{
    id: SeatId;
    cx: number;
    halfW: number;
    shoulderDir: 1 | -1;
  }> = [
    { id: 'linksachter', cx: 0.385, halfW: 0.172, shoulderDir: 1 },
    { id: 'middenachter', cx: 0.0, halfW: 0.156, shoulderDir: 1 },
    { id: 'rechtsachter', cx: -0.385, halfW: 0.172, shoulderDir: -1 },
  ];

  for (const r of rearDefs) {
    const cx = r.cx;
    const hw = r.halfW;
    const sd = r.shoulderDir;

    const shoulderBeltPts = [
      rearBackWorld(cx + sd * (hw - 0.025), 0.225, 0.072),
      rearBackWorld(cx + sd * (hw - 0.045), 0.155, 0.088),
      rearBackWorld(cx + sd * 0.02, 0.035, 0.090),
      rearBackWorld(cx - sd * 0.065, -0.08, 0.088),
      rearBackWorld(cx - sd * (hw - 0.03), -0.175, 0.082),
      new THREE.Vector3(cx - sd * (hw - 0.015), 0.492, -0.78),
    ];

    const lapBeltPts = [
      new THREE.Vector3(cx - sd * (hw - 0.015), 0.492, -0.78),
      new THREE.Vector3(cx - sd * (hw * 0.45), 0.492, -0.688),
      new THREE.Vector3(cx, 0.492, -0.662),
      new THREE.Vector3(cx + sd * (hw * 0.45), 0.492, -0.688),
      new THREE.Vector3(cx + sd * (hw - 0.015), 0.488, -0.78),
    ];

    const outlineLoopPts = [
      rearBackWorld(cx - hw, 0.215, 0.078),
      rearBackWorld(cx, 0.228, 0.078),
      rearBackWorld(cx + hw, 0.215, 0.078),
      rearBackWorld(cx + hw, 0.015, 0.080),
      rearBackWorld(cx + hw, -0.175, 0.078),
      new THREE.Vector3(cx + hw, 0.488, -0.70),
      new THREE.Vector3(cx + hw * 0.92, 0.484, -0.54),
      new THREE.Vector3(cx, 0.486, -0.532),
      new THREE.Vector3(cx - hw * 0.92, 0.484, -0.54),
      new THREE.Vector3(cx - hw, 0.488, -0.70),
      rearBackWorld(cx - hw, -0.175, 0.078),
      rearBackWorld(cx - hw, 0.015, 0.080),
    ];

    specs.push({
      id: r.id,
      center: new THREE.Vector3(cx, 0.64, -0.78),
      hitBoxSize: [hw * 2.05, 0.66, 0.56],
      hitBoxPos: new THREE.Vector3(cx, 0.65, -0.76),
      lightPos: new THREE.Vector3(cx, 0.76, -0.62),
      shoulderBeltPts,
      lapBeltPts,
      outlineLoopPts,
      bucklePos: new THREE.Vector3(cx - sd * (hw - 0.015), 0.492, -0.78),
      unlatchOffset: new THREE.Vector3(sd * 0.042, 0.048, -0.022),
    });
  }

  return specs;
}

function createBeltWebbingTexture(maxAnisotropy = 8): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#181c24';
  ctx.fillRect(0, 0, 128, 128);
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.lineWidth = 3;
  for (let i = -128; i < 256; i += 10) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i + 128, 128);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(16, 2);
  tex.anisotropy = Math.max(1, maxAnisotropy);
  tex.needsUpdate = true;
  return tex;
}

/**
 * Ultra-clean OEM automotive 5-seat 3D Seatbelt & Precision Glow System:
 *  - Physical woven 3D diagonal + lap seatbelt webbing ribbons & metallic latch tongues
 *  - Clean glowing seatbelt energy strand + razor-thin bolster piping outline ONLY on unfastened seats
 *  - Zero floating rings or flat aura planes so the 3D black woven seat fabric reads razor-sharp
 */
export function buildAstraSeatbeltSystem(
  turntable: THREE.Group,
  primaryHex: string,
  secondaryHex: string,
  maxAnisotropy = 8
): SeatbeltSystemRig {
  const group = new THREE.Group();
  turntable.add(group);

  const webbingTex = createBeltWebbingTexture(maxAnisotropy);

  const beltWebbingMat = new THREE.MeshStandardMaterial({
    color: 0x222732,
    map: webbingTex,
    roughness: 0.84,
    metalness: 0.06,
  });

  const buckleBodyMat = new THREE.MeshStandardMaterial({
    color: 0x0e1117,
    roughness: 0.45,
    metalness: 0.22,
  });

  const buckleButtonMat = new THREE.MeshStandardMaterial({
    color: 0xdc2626,
    emissive: 0x450606,
    emissiveIntensity: 0.35,
    roughness: 0.3,
    metalness: 0.08,
  });

  const latchMetalMat = new THREE.MeshPhysicalMaterial({
    color: 0xe2e8f0,
    metalness: 0.94,
    roughness: 0.16,
    clearcoat: 0.5,
  });

  const dividerPipingMat = new THREE.MeshStandardMaterial({
    color: 0x232833,
    roughness: 0.72,
    metalness: 0.08,
  });

  const hitProxyMat = new THREE.MeshBasicMaterial({
    visible: false,
  });

  // Clean stitched fabric divider piping between the 3 rear seating positions
  for (const dx of [-0.19, 0.19]) {
    const seamPts = [
      rearBackWorld(dx, 0.22, 0.074),
      rearBackWorld(dx, -0.18, 0.074),
      new THREE.Vector3(dx, 0.482, -0.68),
      new THREE.Vector3(dx, 0.472, -0.525),
    ];
    const seamMesh = new THREE.Mesh(
      new THREE.TubeGeometry(new THREE.CatmullRomCurve3(seamPts), 24, 0.0055, 8, false),
      dividerPipingMat
    );
    group.add(seamMesh);
  }

  const specs = createFiveSeatSpecs();
  const seats = {} as Record<SeatId, SeatbeltRigItem>;
  const hitProxies: THREE.Mesh[] = [];
  const sharedMats: THREE.Material[] = [
    beltWebbingMat,
    buckleBodyMat,
    buckleButtonMat,
    latchMetalMat,
    dividerPipingMat,
    hitProxyMat,
  ];
  const perSeatMaterials: THREE.Material[] = [];

  for (const spec of specs) {
    const seatGroup = new THREE.Group();
    group.add(seatGroup);

    const glow = createRunningGlowMaterials(primaryHex, secondaryHex);

    // 1. Physical 3D Diagonal + Lap Belt Webbing Ribbons
    const shoulderCurve = new THREE.CatmullRomCurve3(spec.shoulderBeltPts);
    const lapCurve = new THREE.CatmullRomCurve3(spec.lapBeltPts);

    const shoulderRibbonGeo = buildBeltRibbonGeometry(
      shoulderCurve,
      0.044,
      0.005,
      28,
      new THREE.Vector3(0, 0.24, 0.97)
    );
    const lapRibbonGeo = buildBeltRibbonGeometry(
      lapCurve,
      0.042,
      0.005,
      20,
      new THREE.Vector3(0, 0.96, 0.25)
    );
    seatGroup.add(new THREE.Mesh(shoulderRibbonGeo, beltWebbingMat));
    seatGroup.add(new THREE.Mesh(lapRibbonGeo, beltWebbingMat));

    // 2. Clean Precision Glow Core + Tight Soft Halo directly hugging BOTH belt straps
    const shGlowCore = new THREE.Mesh(
      new THREE.TubeGeometry(shoulderCurve, 44, 0.012, 10, false),
      glow.coreMaterial
    );
    shGlowCore.renderOrder = 14;
    const shGlowHalo = new THREE.Mesh(
      new THREE.TubeGeometry(shoulderCurve, 44, 0.026, 10, false),
      glow.haloMaterial
    );
    shGlowHalo.renderOrder = 15;
    seatGroup.add(shGlowCore, shGlowHalo);

    const lapGlowCore = new THREE.Mesh(
      new THREE.TubeGeometry(lapCurve, 32, 0.010, 10, false),
      glow.coreMaterial
    );
    lapGlowCore.renderOrder = 14;
    const lapGlowHalo = new THREE.Mesh(
      new THREE.TubeGeometry(lapCurve, 32, 0.022, 10, false),
      glow.haloMaterial
    );
    lapGlowHalo.renderOrder = 15;
    seatGroup.add(lapGlowCore, lapGlowHalo);

    // 3. Razor-Thin Ambient LED Seat-Piping Contour Loop (crisp OEM luxury highlight!)
    const outlineCurve = new THREE.CatmullRomCurve3(spec.outlineLoopPts, true);
    const outlineCore = new THREE.Mesh(
      new THREE.TubeGeometry(outlineCurve, 64, 0.0052, 8, true),
      glow.coreMaterial
    );
    outlineCore.renderOrder = 14;
    const outlineHalo = new THREE.Mesh(
      new THREE.TubeGeometry(outlineCurve, 64, 0.014, 8, true),
      glow.haloMaterial
    );
    outlineHalo.renderOrder = 15;
    seatGroup.add(outlineCore, outlineHalo);

    // 4. Sculpted 3D Buckle Receiver + Release Button + Subtle Status LED + Animated Metallic Tongue
    const buckleReceiver = new THREE.Group();
    buckleReceiver.position.copy(spec.bucklePos);
    seatGroup.add(buckleReceiver);

    const receiverHousing = new THREE.Mesh(
      new THREE.BoxGeometry(0.036, 0.056, 0.028),
      buckleBodyMat
    );
    buckleReceiver.add(receiverHousing);

    const releaseBtn = new THREE.Mesh(
      new THREE.BoxGeometry(0.024, 0.016, 0.022),
      buckleButtonMat
    );
    releaseBtn.position.set(0, 0.026, 0.002);
    buckleReceiver.add(releaseBtn);

    const buckleStatusMat = new THREE.MeshStandardMaterial({
      color: 0x10b981,
      emissive: 0x10b981,
      emissiveIntensity: 0.45,
      roughness: 0.25,
    });
    perSeatMaterials.push(buckleStatusMat);
    const statusLed = new THREE.Mesh(
      new THREE.BoxGeometry(0.022, 0.007, 0.030),
      buckleStatusMat
    );
    statusLed.position.set(0, 0.006, 0);
    buckleReceiver.add(statusLed);

    const latchedPos = spec.bucklePos.clone().add(new THREE.Vector3(0, 0.036, 0.005));
    const unlatchedPos = latchedPos.clone().add(spec.unlatchOffset);

    const buckleLatchGroup = new THREE.Group();
    buckleLatchGroup.position.copy(latchedPos);
    seatGroup.add(buckleLatchGroup);

    const tongueMetal = new THREE.Mesh(
      new THREE.BoxGeometry(0.022, 0.028, 0.006),
      latchMetalMat
    );
    buckleLatchGroup.add(tongueMetal);

    const tongueGrip = new THREE.Mesh(
      new THREE.BoxGeometry(0.034, 0.016, 0.012),
      buckleBodyMat
    );
    tongueGrip.position.y = 0.018;
    buckleLatchGroup.add(tongueGrip);

    // 5. Soft localized PointLight casting warm glow onto the 3D black seat cloth ribs
    const seatLight = new THREE.PointLight(new THREE.Color(primaryHex), 0, 0.95, 1.9);
    seatLight.position.copy(spec.lightPos);
    seatGroup.add(seatLight);

    // 6. Invisible simplified click hitbox for direct 3D seat toggling
    const hitProxy = new THREE.Mesh(
      new THREE.BoxGeometry(...spec.hitBoxSize),
      hitProxyMat
    );
    hitProxy.position.copy(spec.hitBoxPos);
    hitProxy.userData.seatId = spec.id;
    seatGroup.add(hitProxy);
    hitProxies.push(hitProxy);

    seats[spec.id] = {
      id: spec.id,
      center: spec.center.clone(),
      group: seatGroup,
      hitProxy,
      glow,
      seatLight,
      buckleLatchGroup,
      buckleStatusMat,
      currentAlert: 0,
      latchedPos,
      unlatchedPos,
    };
  }

  const primaryColor = new THREE.Color(primaryHex);
  const okColor = new THREE.Color(0x10b981);

  return {
    group,
    seats,
    hitProxies,
    setColors(pHex: string, sHex: string) {
      primaryColor.set(pHex);
      (Object.values(seats) as SeatbeltRigItem[]).forEach((item) => {
        item.glow.setColors(pHex, sHex);
        item.seatLight.color.copy(primaryColor);
      });
    },
    updateSeat(
      id: SeatId,
      alertAmount: number,
      phaseCycles: number,
      sceneBoost: number
    ) {
      const item = seats[id];
      if (!item) return;
      item.currentAlert = alertAmount;

      // Clean, refined glow intensity (zero blown-out bloom clutter)
      const effectiveIntensity = THREE.MathUtils.clamp(
        alertAmount * (0.62 + 0.36 * sceneBoost),
        0,
        1.0
      );
      item.glow.setIntensity(effectiveIntensity);
      item.glow.setPhase(phaseCycles);

      const pulse = 0.78 + 0.22 * Math.sin(phaseCycles * Math.PI * 2);
      item.seatLight.intensity = effectiveIntensity * 0.95 * pulse;

      // Physically animate latch tongue popping cleanly out of buckle when unfastened
      item.buckleLatchGroup.position.lerpVectors(
        item.latchedPos,
        item.unlatchedPos,
        alertAmount
      );
      item.buckleLatchGroup.rotation.z = alertAmount * 0.24;

      // Subtle buckle LED shifts cleanly between emerald (fastened) and alert color
      item.buckleStatusMat.color.copy(okColor).lerp(primaryColor, alertAmount);
      item.buckleStatusMat.emissive.copy(okColor).lerp(primaryColor, alertAmount);
      item.buckleStatusMat.emissiveIntensity =
        0.35 + alertAmount * (1.1 * pulse);
    },
    dispose() {
      webbingTex.dispose();
      sharedMats.forEach((m) => m.dispose());
      perSeatMaterials.forEach((m) => m.dispose());
      (Object.values(seats) as SeatbeltRigItem[]).forEach((item) => {
        item.glow.dispose();
      });
    },
  };
}
