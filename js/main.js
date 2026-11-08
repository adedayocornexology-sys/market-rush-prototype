import * as THREE from 'three/webgpu';
import { pass, mrt, output, normalView, positionView, metalness, roughness, vec2, vec3, smoothstep } from 'three/tsl';
import { ssr } from 'three/addons/tsl/display/SSRNode.js';
import { createPostProcessing } from './post-processing.js';
import { ClusteredLighting } from 'three/addons/lighting/ClusteredLighting.js';
import { getLocationLabel, isTypingInField, ROADS, NYC_LANDMARKS, TELEPORT_LOCATIONS, PHONE, PHONE_AREA } from './city-config.js';
import { buildCityGrid } from './city-grid.js';
import { buildBoroughs } from './boroughs.js';
import { buildLandmarks } from './landmarks.js';
import { buildCityBlocks } from './buildings.js';
import { buildStreetDetails } from './street-details.js';
import { createTrafficSystem, createHighwayTraffic } from './traffic.js';
import { buildRoadPaint } from './road-paint.js';
import { ThirdPersonControllerManager } from './controllers.js';
import { TouchControls } from './touch-controls.js';
import { GamepadControls } from './gamepad-controls.js';
import { CameraSystem, CAMERA_PRESETS } from './cameras.js';
import { LightingSystem } from './lighting.js';
import { NYCMapSystem } from './nyc-map.js';
import { setupSceneCulling, updateSceneCulling } from './scene-culling.js';
import { CityAudioSystem } from './audio-system.js';

// Phone mode (PHONE, js/city-config.js): what an iPhone's GPU keeps. With the full set of effects it loses the device
// ("GPU lost: destroyed") right after the first frame, chiefly over the clustered lights' budget (256).
// Switches, also on a computer: ?phone ?full ?r=<metres> ?lights=<n> ?fx (phones keep shadows, AA & SSR) ?noshadow ?noaa
// ?nossr ?nostorage ?noreverse ?webgl ?probe (runs through the variants in turn and shows which ones live)
const FX_QUERY = new URLSearchParams(location.search);
// ?world=lagos selects the authored Marina blockout; anything else keeps the NYC build (the live Pages link).
const WORLD = FX_QUERY.get('world') === 'lagos' ? 'lagos' : 'nyc';
const PHONE_FX_OFF = PHONE && !FX_QUERY.has('fx') ? ['noshadow', 'noaa', 'nossr', 'webgl'] : [];
const FX_OFF = { has: (k) => FX_QUERY.has(k) || PHONE_FX_OFF.includes(k), get: (k) => FX_QUERY.get(k) };
let leaving = false; // the page is going away (phone mode lets the GPU go then, see pagehide): not a loss

// The GPU gave up on the city: say so instead of leaving a frozen picture with sound under it
function gpuLost(audioSystem) {
  if (leaving) return;
  if (PROBE >= 0) return probeNext('LOST');
  audioSystem?.setEnabled?.(false);
  loadingOverlay?.classList.add('hidden');
  const q = location.search ? location.search.replace(/^\?/, '&') : '';
  const box = document.createElement('div');
  box.id = 'gpu-lost';
  box.innerHTML = `<div><h2>This device's GPU dropped the city</h2>
    <p>Try a smaller area (<a href="?r=600${q}">?r=600</a>), the WebGL renderer (<a href="?webgl${q}">?webgl</a>) or fewer
    lights (<a href="?lights=8${q}">?lights=8</a>), or run the <a href="?probe=0">phone test</a> to see which settings
    this device keeps.</p></div>`;
  document.body.append(box);
}

// The phone test (?probe=0): each variant in turn, kept when it renders for 10 s after its first frame; the results
// stay in this browser (localStorage) and are listed at the end
// (the whole island last: it may take the tab down, see below)
const PROBES = ['', 'lights=64', 'fx', 'r=1300', 'r=2000', 'r=600', 'webgl', 'r=0'];
const PROBE = FX_QUERY.has('probe') ? +FX_QUERY.get('probe') : -1;
let probed = false;
function probeResults() {
  try { return JSON.parse(localStorage.getItem('nyc-phone-probe')) || []; } catch { return []; }
}
function probeNext(result) {
  if (probed) return;
  probed = true;
  const results = PROBE === 0 ? [] : probeResults();
  results.push(`${PROBES[PROBE] || 'phone defaults'}: ${result}`);
  try {
    localStorage.setItem('nyc-phone-probe', JSON.stringify(results));
    localStorage.removeItem('nyc-phone-probe-running');
  } catch { /* shown below anyway */ }
  const n = PROBE + 1;
  setTimeout(() => {
    if (n < PROBES.length) location.replace(`?phone&probe=${n}${PROBES[n] ? `&${PROBES[n]}` : ''}`);
    else (document.getElementById('probe-label') || document.body).innerHTML = `Phone test finished:<br>${results.join('<br>')}`;
  }, 1200);
}
if (PROBE >= 0) {
  // A variant that takes the whole tab down gets this same page again (the browser reloads it): note it and go on
  let running = null;
  try { running = localStorage.getItem('nyc-phone-probe-running'); } catch { /* no storage: no crash detection */ }
  if (running === String(PROBE)) {
    probeNext('CRASHED (the tab was reloaded)');
  } else {
    try { localStorage.setItem('nyc-phone-probe-running', String(PROBE)); } catch { /* as above */ }
  }
  addEventListener('DOMContentLoaded', () => document.body.insertAdjacentHTML('beforeend', `<div id="probe-label">Phone test ${PROBE + 1} of ${PROBES.length} [${PROBES[PROBE] || 'phone defaults'}]: the page reloads by itself a few times.</div>`));
  setTimeout(() => probeNext('TIMEOUT (no first frame in 120 s)'), 120000);
}

// js/main.js
// Main entry point for New York City (Midtown Manhattan) in Three.js WebGPURenderer & TSL (three.js dev, see index.html)

async function initApp() {
  const container = document.getElementById('canvas-container');
  const loadingOverlay = document.getElementById('loading-overlay');
  const loadingStatus = document.getElementById('loading-status');
  const loadingTrack = loadingOverlay ? loadingOverlay.querySelector('.loader-track') : null;
  const loadingFill = document.getElementById('loading-progress');
  // The loading bar sweeps while the city is being built (the main thread is busy) and fills as the shaders compile
  const setLoadingProgress = (p) => {
    if (!loadingFill) return;
    if (loadingTrack) loadingTrack.classList.remove('is-indeterminate');
    loadingFill.style.transform = `scaleX(${Math.min(1, Math.max(0, p))})`;
  };

  if (loadingStatus) {
    loadingStatus.textContent = `Initializing Three.js r${THREE.REVISION} WebGPURenderer & TSL Shaders...`;
  }

  // A bar that never moves looks broken: after 45 s say what is actually happening
  setTimeout(() => {
    if (!loadingOverlay || loadingOverlay.classList.contains('hidden') || !loadingStatus) return;
    loadingStatus.textContent = 'Still compiling this city for your GPU — weak phones can take a minute or more.';
  }, 45000);

  // 1. Initialize Three.js WebGPURenderer with 32-bit float reversedDepthBuffer
  const renderer = new THREE.WebGPURenderer({
    forceWebGL: FX_OFF.has('webgl'),
    antialias: !FX_OFF.has('noaa'),
    powerPreference: 'high-performance',
    reversedDepthBuffer: !FX_OFF.has('noreverse')
  });
  renderer.setPixelRatio(1.0);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = !FX_OFF.has('noshadow');
  // The clustered lights' budget: 256 street lamps, shop lights and screen glows at once. Phone mode 16, which an
  // iPhone's GPU keeps (with 256 it drops the device right after the first frame)
  renderer.lighting = new ClusteredLighting(+FX_OFF.get('lights') || (PHONE ? 16 : 256), 32, 28, 48);
  container.appendChild(renderer.domElement);

  // Adaptive render scale (phone): a weak GPU runs out of fill rate long before it runs out of city. Render fewer
  // pixels and upscale instead of deleting geometry, so the art stays the same. 1.0 -> 0.5 of the CSS size; the
  // loop below steers it towards ~30 fps.
  let renderScale = PHONE ? 0.65 : 1.0; // 0.65 of the CSS size is soft on a 6" screen, not on the geometry
  const applyRenderScale = (scale) => {
    renderScale = Math.min(1.0, Math.max(0.5, Math.round(scale * 100) / 100));
    renderer.setPixelRatio(renderScale);
    renderer.setSize(window.innerWidth, window.innerHeight);
  };

  // A lost context is not a crash: without preventDefault the tab gives up and the page freezes for good. Hold the
  // last frame, wait for the driver (Android reclaims contexts under memory pressure), then resume at a lower scale.
  let contextLosses = 0;
  renderer.domElement.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    contextLosses += 1;
    console.warn(`[gpu] context lost (#${contextLosses}) — waiting for the driver to hand it back`);
    if (loadingStatus) loadingStatus.textContent = 'Your GPU reclaimed memory. Recovering the cityâ€¦';
    if (loadingOverlay && contextLosses < 3) loadingOverlay.classList.remove('hidden');
  });
  renderer.domElement.addEventListener('webglcontextrestored', () => {
    console.warn('[gpu] context restored — resuming at 0.6 scale');
    applyRenderScale(0.6);
    if (loadingOverlay) loadingOverlay.classList.add('hidden');
  });

  // Start-up phase timings (logged once as "[init] ...") to keep load-time regressions traceable
  let initTimings = [];
  let initMark = performance.now();
  const markInit = (label) => {
    const now = performance.now();
    initTimings.push(`${label} ${Math.round(now - initMark)}ms${performance.memory ? ` ${Math.round(performance.memory.usedJSHeapSize / 1e6)}MB` : ''}`);
    initMark = now;
  };

  await renderer.init();
  markInit('renderer');
  if (PHONE) applyRenderScale(renderScale);

  // Build phases below run synchronously for seconds at a time (9-12 s each on a Celeron; several times that on an
  // Android Go phone). A main thread that never yields is what makes Android call the page unresponsive and kill the
  // tab, so hand it back between phases: the loading bar repaints and the OS keeps the page alive.
  const yieldToBrowser = () => new Promise((resolve) => setTimeout(resolve, 0));

  // 2. Build Scene & Physical Atmospheric Sky / PMREM IBL / 4096x4096 Shadow Lighting
  const scene = new THREE.Scene();
  const lightingSystem = new LightingSystem(scene, renderer);
  markInit('lighting');
  await yieldToBrowser();

  if (loadingStatus) {
    loadingStatus.textContent = WORLD === 'lagos'
      ? 'Building Lagos Island: Marina, Broad Street & the lagoon...'
      : 'Constructing Manhattan Grid, Landmarks & Streetscape...';
  }

  // 3. Build the selected world. New York stays byte-for-byte the same path; Lagos has its own authored
  // district and never imports nyc-geodata.js.
  let cityGrid, boroughs, cityBlocks, streetDetails, trafficSystem, highwayTraffic, allColliders, marina = null;
  if (WORLD === 'lagos') {
    const marinaModule = await import('./marina-world.js');
    marina = await marinaModule.buildMarinaWorld(scene, renderer, lightingSystem);
    marina.applyPlayerDanfo = (manager, targetScene) => marinaModule.applyPlayerDanfo(manager, targetScene);
    marina.applyUi = () => marinaModule.applyMarinaUi(marina);
    ({ cityGrid, boroughs, cityBlocks, streetDetails, trafficSystem, highwayTraffic, allColliders } = marina);
    markInit('marina');
    await yieldToBrowser();
  } else {
    cityGrid = buildCityGrid(scene);
    markInit('cityGrid');
    await yieldToBrowser();
    boroughs = buildBoroughs(scene, { sidewalks: cityGrid.sidewalks });
    markInit('boroughs');
    await yieldToBrowser();
    const { colliders: landmarkColliders } = buildLandmarks(scene);
    markInit('landmarks');
    await yieldToBrowser();
    cityBlocks = buildCityBlocks(scene);
    markInit('blocks');
    await yieldToBrowser();
    allColliders = [...landmarkColliders, ...cityBlocks.colliders, ...boroughs.colliders, ...(cityGrid.colliders || [])];

    streetDetails = buildStreetDetails(scene);
    markInit('streetDetails');
    await yieldToBrowser();
    // Buildings turned along non-grid streets have oriented colliders whose world bounds reach past their lots: they stay
    // inside the property line anyway, so the road network (lanes & sidewalks) doesn't need them.
    // Elevated building sections that clear even a bus don't obstruct ground traffic.
    trafficSystem = createTrafficSystem(scene, cityGrid.sidewalks, [
      ...cityGrid.footprints,
      ...streetDetails.footprints,
      ...allColliders.filter((c) => !c.obb && (c.minY ?? 0) < 3.5)
    ], streetDetails.signalIntersections);
    markInit('traffic');
    await yieldToBrowser();
    highwayTraffic = createHighwayTraffic(scene, cityGrid.highwayLanes);
    buildRoadPaint(scene, trafficSystem.network);
    markInit('roadPaint');
    await yieldToBrowser();
  }

  // 4. Initialize Third-Person Controllers (Person, Car, Cyclist, Helicopter) & Multi-Camera System
  const controllerManager = new ThirdPersonControllerManager(scene, allColliders);
  const PLAYER_STATE_KEY = `market-rush-player-${WORLD}`;
  // Reuse teleport placement so saved players return at rest, close to their last positions.
  try {
    const saved = JSON.parse(localStorage.getItem(PLAYER_STATE_KEY));
    if (saved?.version === 1) {
      for (const mode of Object.keys(controllerManager.entities)) {
        const p = saved.entities?.[mode];
        if (!p || ![p.x, p.y, p.z, p.heading].every(Number.isFinite)) continue;
        controllerManager.setMode(mode);
        controllerManager.teleportActiveTo(p.x, p.z, p.heading, p.y);
      }
      controllerManager.setMode(Object.hasOwn(controllerManager.entities, saved.activeMode) ? saved.activeMode : 'car');
    }
  } catch { /* Missing or unavailable storage does not prevent playing. */ }

  // Lagos: put every mode on the Marina, not on Times Square, then start in the danfo.
  if (WORLD === 'lagos' && marina) {
    for (const mode of Object.keys(controllerManager.entities)) {
      controllerManager.setMode(mode);
      controllerManager.teleportActiveTo(
        marina.spawn.x, marina.spawn.z, marina.spawn.heading,
        mode === 'helicopter' ? 55 : 0
      );
    }
    controllerManager.setMode('car');
    if (marina.applyPlayerDanfo) marina.applyPlayerDanfo(controllerManager, scene);
  }

  function savePlayerState() {
    try {
      const entities = Object.fromEntries(Object.entries(controllerManager.entities).map(([mode, entity]) => [mode, {
        x: entity.position.x, y: entity.position.y, z: entity.position.z, heading: entity.heading
      }]));
      localStorage.setItem(PLAYER_STATE_KEY, JSON.stringify({ version: 1, activeMode: controllerManager.activeMode, entities }));
    } catch { /* Storage may be disabled or full. */ }
  }

  const cameraSystem = new CameraSystem(renderer.domElement, controllerManager);
  const touchControls = new TouchControls(controllerManager);
  const soundButton = document.getElementById('btn-sound');
  const audioSystem = new CityAudioSystem({ controllerManager, trafficSystem, highwayTraffic, streetDetails }, {
    onStateChange: updateSoundButton
  });
  function updateSoundButton() {
    if (!soundButton) return;
    soundButton.disabled = !audioSystem.supported;
    soundButton.setAttribute('aria-pressed', String(audioSystem.enabled));
    soundButton.setAttribute('aria-label', audioSystem.enabled ? 'Mute sound' : 'Enable sound');
    soundButton.title = audioSystem.supported ? `${audioSystem.enabled ? 'Mute' : 'Enable'} sound [N]` : 'Web Audio is unavailable';
    soundButton.querySelector('use').setAttribute('href', audioSystem.enabled ? '#i-sound' : '#i-sound-off');
  }
  soundButton?.addEventListener('click', () => audioSystem.setEnabled(!audioSystem.enabled));
  updateSoundButton();
  // pagehide also covers navigation away on mobile; preserve the context across back-forward cache restores.
  window.addEventListener('pagehide', (event) => {
    savePlayerState();
    if (!event.persisted) audioSystem.dispose();
    // phone mode: let the GPU go now (a page kept for "Back" would hold its whole city on it, and an iPhone gives up
    // after two or three of them); "Back" builds it again (pageshow below)
    if (PHONE) {
      leaving = true;
      try { renderer.backend.device?.destroy(); } catch { /* gone already */ }
    }
  });
  if (PHONE) window.addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) savePlayerState(); });
  markInit('controllers');
  await yieldToBrowser();

  // Island-wide static geometry: chunk & distance-cull the small props, shadow stand-ins for the big casters
  // (scene-culling.js). The Marina blockout is one compact district; frustum culling is enough.
  if (WORLD !== 'lagos') {
    const cullingRoots = ['ManhattanCityGrid', 'ManhattanCityBlocks', 'ManhattanStreetDetails', 'ManhattanLandmarks', 'Boroughs']
      .map((name) => scene.getObjectByName(name))
      .filter(Boolean);
    // (phone mode, no sun shadows: no shadow stand-ins either, ~40 MB)
    setupSceneCulling(scene, cullingRoots, lightingSystem.sunLight.castShadow ? lightingSystem.sunLight.shadow : null);
  }
  if (FX_QUERY.has('debug')) window.nyc = { THREE, scene, renderer, world: marina, controllerManager, cameraSystem, lightingSystem }; // (for measuring from the console)
  markInit('culling');
  await yieldToBrowser();

  // On WebGPU, small InstancedMeshes (<= 1000 instances) keep their matrices in uniform buffers that three.js
  // re-uploads on every draw of every pass (~2.5 MB/frame with the shadow cascades, stalling the GPU queue).
  // Storage attributes only upload when needed; WebGL2 needs ordinary instanced attributes for correct transforms.
  if (renderer.backend.isWebGPUBackend && !FX_OFF.has('nostorage')) {
    scene.traverse((object) => {
      if (object.isInstancedMesh) {
        object.instanceMatrix = new THREE.StorageInstancedBufferAttribute(object.instanceMatrix.array, 16);
      }
    });
  }

  // 5. TSL RenderPipeline with Half-Res Screen Space Reflections (SSRNode), Bloom & Filmic Toning
  //    Fade out distant and matte surfaces so SSR spends its rays on visible glossy reflections.
  const scenePass = pass(scene, cameraSystem.camera);
  // The multisampled colour attachments (output, normal, metalRough) only need resolving, never storing: discarding
  // them spares the GPU writing 3 x 4 samples per pixel to memory every frame (transient, memoryless attachments where
  // the browser supports them). The multisampled depth stays stored: SSR reads it.
  scenePass.renderTarget.storeMultisampledColorBuffer = false;
  const ssrFade = smoothstep(360.0, 180.0, positionView.z.negate());
  const maxSSRRoughness = 0.75;
  const sceneMRT = mrt({
    output: output,
    normal: normalView,
    metalRough: vec2(roughness.lessThan(maxSSRRoughness).select(metalness.mul(ssrFade), 0), roughness)
  });
  sceneMRT.setBlendMode('normal', new THREE.BlendMode(THREE.MaterialBlending));
  sceneMRT.setBlendMode('metalRough', new THREE.BlendMode(THREE.MaterialBlending));
  scenePass.setMRT(sceneMRT); // (always: without it some shaders come out invalid, even with ?nossr)

  const scenePassColor = scenePass.getTextureNode('output');
  const reflections = FX_OFF.has('nossr') ? vec3(0) : (() => {
    const scenePassDepth = scenePass.getTextureNode('depth');
    const scenePassNormal = scenePass.getTextureNode('normal');
    const scenePassMetalRough = scenePass.getTextureNode('metalRough');

    const ssrPass = ssr(scenePassColor, scenePassDepth, scenePassNormal, {
      metalnessNode: scenePassMetalRough.r,
      roughnessNode: scenePassMetalRough.g,
      camera: cameraSystem.camera
    });
    ssrPass.resolutionScale = 0.5;
    ssrPass.blurQuality = 1;
    ssrPass.maxDistance.value = 42;
    ssrPass.thickness.value = 0.85;
    // Fewer coarse steps, then refine detected hits to keep reflection edges precise.
    ssrPass.quality.value = 0.25;
    ssrPass.binaryRefine = true;
    ssrPass.intensity.value = 0.50;
    ssrPass.screenEdgeFadeBlack = true;

    // Roughness mip blur must not spread reflections back onto matte or nonreflective surfaces.
    const reflectionMask = scenePassMetalRough.r.greaterThan(0).select(smoothstep(maxSSRRoughness, 0.55, scenePassMetalRough.g), 0);
    return ssrPass.mul(reflectionMask);
  })();
  const colorGrade = createPostProcessing(renderer, scenePassColor, reflections);
  const renderPipeline = new THREE.RenderPipeline(renderer, colorGrade.outputNode);
  if (window.nyc) window.nyc.renderPipeline = renderPipeline; // (?debug: let probes render an arbitrary camera)

  // Lagos swaps the NYC-specific teleport list, scenic cameras, minimap and time label before the UI is queried.
  if (WORLD === 'lagos' && marina?.applyUi) marina.applyUi();

  // 6. Wire UI Controls (Strictly using safe DOM APIs: textContent, classList, addEventListener)
  const modeButtons = document.querySelectorAll('[data-mode]');
  const cameraButtons = document.querySelectorAll('[data-camera]');
  const timeButtons = document.querySelectorAll('[data-time]');
  const teleportButtons = document.querySelectorAll('[data-teleport]');
  const hudToggleBtn = document.getElementById('btn-toggle-hud');
  const modeSwitch = document.getElementById('mode-switch');
  touchControls.onAvailabilityChange = placeModeIndicator;

  const elFps = document.getElementById('hud-fps');
  const elMode = document.getElementById('hud-active-mode');
  const elCamera = document.getElementById('hud-active-camera');
  const elSpeed = document.getElementById('hud-speed');
  const elSpeedMeter = document.getElementById('hud-speed-meter');
  const elAltitude = document.getElementById('hud-altitude');
  const elLocation = document.getElementById('hud-location');
  const elControlsHint = document.getElementById('hud-controls-hint');
  const gamepadControls = new GamepadControls(controllerManager, cameraSystem, {
    onCycleMode: (step) => {
      const modes = ['person', 'car', 'cyclist', 'helicopter'];
      selectMode(modes[(modes.indexOf(controllerManager.activeMode) + step + modes.length) % modes.length]);
    },
    onCycleCamera: cycleCamera,
    onToggleMap: () => mapSystem.toggleFullMap(!mapSystem.isFullMapOpen),
    onCloseMap: () => mapSystem.toggleFullMap(false)
  });

  // Keyboard guide for each mode: [keys, action]
  const controlHints = {
    person: [[['W', 'S'], 'Walk'], [['A', 'D'], 'Turn'], [['Shift'], 'Sprint'], [['Space'], 'Jump'], [['Drag'], 'Orbit']],
    car: [[['W', 'S'], 'Drive / Reverse'], [['A', 'D'], 'Steer'], [['Shift'], 'Boost'], [['B'], 'Horn'], [['Drag'], 'Orbit']],
    cyclist: [[['W', 'S'], 'Pedal / Brake'], [['A', 'D'], 'Lean & Turn'], [['Shift'], 'Sprint'], [['Drag'], 'Orbit']],
    helicopter: [[['W', 'S'], 'Pitch'], [['A', 'D'], 'Yaw'], [['Space', 'E'], 'Ascend'], [['Q', 'C'], 'Descend'], [['Shift'], 'Boost']]
  };
  // Boosted top speeds in mph (controllers.js caps them at 8.2, 36, 19 & 52 m/s): full scale of the speed meter
  const topSpeedMph = { person: 18, car: 81, cyclist: 43, helicopter: 116 };

  function renderControlHints(mode) {
    if (!elControlsHint) return;
    const items = (controlHints[mode] || []).map(([keys, action]) => {
      const item = document.createElement('span');
      item.className = 'hint';
      for (const key of keys) {
        const kbd = document.createElement('kbd');
        kbd.textContent = key;
        item.appendChild(kbd);
      }
      const label = document.createElement('span');
      label.className = 'hint-label';
      label.textContent = action;
      item.appendChild(label);
      return item;
    });
    elControlsHint.replaceChildren(...items);
  }

  // The taxi-yellow pill under the selected mode glides from button to button
  function placeModeIndicator() {
    const active = modeSwitch ? modeSwitch.querySelector('.mode-btn.active') : null;
    if (!active) return;
    modeSwitch.style.setProperty('--ind-x', `${active.offsetLeft}px`);
    modeSwitch.style.setProperty('--ind-w', `${active.offsetWidth}px`);
  }

  function selectMode(mode) {
    controllerManager.setMode(mode);
    touchControls.setMode(controllerManager.activeMode);
    gamepadControls.reset();
    modeButtons.forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-mode') === mode);
    });
    document.body.dataset.mode = mode;
    placeModeIndicator();
    const ent = controllerManager.getActiveEntity();
    if (elMode) elMode.textContent = ent.label;
    renderControlHints(mode);

    // If currently on a static scenic camera, switch to 3rd-Person Chase so user sees their selected character/vehicle
    const currentCam = cameraSystem.getActivePreset();
    if (currentCam.category !== 'follow') {
      selectCamera('chase', false);
    }
  }

  const followCameras = WORLD === 'lagos' ? CAMERA_PRESETS.filter((p) => p.category === 'follow') : CAMERA_PRESETS;

  function selectCamera(camId, snap = false) {
    if (WORLD === 'lagos' && !followCameras.some((p) => p.id === camId)) return;
    cameraSystem.setCameraPreset(camId, snap);
    cameraButtons.forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-camera') === camId);
    });
    const preset = cameraSystem.getActivePreset();
    if (elCamera) elCamera.textContent = preset.name;
  }

  // Steps through the available presets (V / Shift+V, and the arrows either side of the camera name)
  function cycleCamera(step) {
    const n = followCameras.length;
    const idx = followCameras.findIndex((p) => p.id === cameraSystem.activePresetId);
    selectCamera(followCameras[(idx + step + n) % n].id, true);
  }

  function selectTime(timeId) {
    lightingSystem.applyPreset(timeId);
    colorGrade.applyPreset(lightingSystem.activePresetId);
    timeButtons.forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-time') === timeId);
    });
  }

  // Popovers (native [popover]: light dismiss & Esc for free) open against the control that toggles them: data-anchor
  // names the element they sit above / below, data-align the one whose right edge they line up with
  const popovers = document.querySelectorAll('.popover[popover]');
  const supportsPopover = typeof HTMLElement.prototype.togglePopover === 'function';
  function closePopovers() {
    if (!supportsPopover) return;
    popovers.forEach((pop) => {
      if (pop.matches(':popover-open')) pop.hidePopover();
    });
  }
  popovers.forEach((pop) => {
    const invoker = document.querySelector(`[popovertarget="${pop.id}"]`);
    pop.addEventListener('beforetoggle', (e) => {
      const open = e.newState === 'open';
      if (invoker) invoker.classList.toggle('is-open', open);
      if (!open) return;
      const anchor = document.getElementById(pop.dataset.anchor) || invoker;
      const align = document.getElementById(pop.dataset.align) || invoker;
      if (!anchor || !align) return;
      const r = anchor.getBoundingClientRect();
      const spaceAbove = Math.max(0, r.top - 20);
      const spaceBelow = Math.max(0, window.innerHeight - r.bottom - 20);
      let above = pop.dataset.side === 'above';
      // The camera control moves to the top on touch screens; open toward the available space.
      if ((above ? spaceAbove : spaceBelow) < 160) above = spaceAbove > spaceBelow;
      pop.style.right = `${Math.max(8, window.innerWidth - align.getBoundingClientRect().right)}px`;
      if (above) {
        pop.style.top = 'auto';
        pop.style.bottom = `${window.innerHeight - r.top + 8}px`;
        pop.style.maxHeight = `${spaceAbove}px`;
      } else {
        pop.style.bottom = 'auto';
        pop.style.top = `${r.bottom + 8}px`;
        pop.style.maxHeight = `${spaceBelow}px`;
      }
    });
  });

  modeButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      selectMode(btn.getAttribute('data-mode'));
    });
  });

  cameraButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      selectCamera(btn.getAttribute('data-camera'), true);
      closePopovers();
    });
  });

  const camPrevBtn = document.getElementById('cam-prev');
  const camNextBtn = document.getElementById('cam-next');
  if (camPrevBtn) camPrevBtn.addEventListener('click', () => cycleCamera(-1));
  if (camNextBtn) camNextBtn.addEventListener('click', () => cycleCamera(1));

  timeButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      selectTime(btn.getAttribute('data-time'));
    });
  });

  // A mouse click mustn't leave the focus on a HUD button, or Space (jump / ascend) and Enter would press it again
  document.addEventListener('click', (e) => {
    const btn = e.target instanceof Element ? e.target.closest('button') : null;
    if (btn && e.detail > 0) btn.blur();
  });

  // Where you are: the place's name over its street corner, drawn as a pair of NYC street-name signs
  const roadNames = new Set(ROADS.map((r) => r.name));
  const placeNames = new Set(NYC_LANDMARKS.map((l) => l.name));
  let locationText = '';
  function renderLocation(label) {
    if (!elLocation || label === locationText) return;
    locationText = label;
    let place = '';
    let streets = label;
    const split = label.indexOf(' Â· ');
    if (split >= 0) {
      place = label.slice(0, split);
      streets = label.slice(split + 3);
    } else if (placeNames.has(label) || (!label.includes(' & ') && !roadNames.has(label))) {
      place = label;
      streets = '';
    }
    const nodes = [];
    if (place) {
      const el = document.createElement('div');
      el.className = 'location-place';
      el.textContent = place;
      nodes.push(el);
    }
    if (streets) {
      const row = document.createElement('div');
      row.className = 'location-signs';
      if (streets.startsWith('near ')) {
        streets = streets.slice(5);
        const near = document.createElement('span');
        near.className = 'location-near';
        near.textContent = 'near';
        row.appendChild(near);
      }
      for (const name of streets.split(' & ')) {
        const sign = document.createElement('span');
        sign.className = 'street-sign';
        sign.textContent = name;
        row.appendChild(sign);
      }
      nodes.push(row);
    }
    elLocation.replaceChildren(...nodes);
  }

  function teleportTo(x, z, heading = Math.PI) {
    const destination = controllerManager.teleportActiveTo(x, z, heading);
    touchControls.reset();
    gamepadControls.reset();
    cameraSystem.resetForTeleport();
    selectCamera('chase', true);
    mapSystem.waypoint = {
      x: destination.x,
      z: destination.z,
      name: locationLabel(destination.x, destination.z)
    };
    return destination;
  }

  const locationLabel = marina?.getLocationLabel || getLocationLabel;
  const mapSystem = WORLD === 'lagos' ? {
    isFullMapOpen: false,
    waypoint: null,
    update() {},
    toggleFullMap() {},
    renderFullMap() {},
    resizeFullCanvas() {}
  } : new NYCMapSystem({
    controllerManager,
    cameraSystem,
    trafficSystem,
    allBlocks: cityBlocks.allBlocks,
    onToggle: (open) => {
      controllerManager.resetInput();
      touchControls.setEnabled(!open);
      gamepadControls.setEnabled(!open);
      const mapHint = document.getElementById('fullmap-hover-info');
      if (open && touchControls.available && mapHint) {
        mapHint.textContent = 'Tap to teleport Â· Drag to pan Â· Use + / âˆ’ to zoom';
      }
    },
    onTeleport: teleportTo
  });

  teleportButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-teleport');
      const loc = (WORLD === 'lagos' ? marina.teleports : TELEPORT_LOCATIONS)[key];
      if (loc) {
        teleportTo(loc.x, loc.z, loc.heading);
      }
      closePopovers();
    });
  });

  const openMapBtn = document.getElementById('btn-open-map');
  if (openMapBtn) openMapBtn.addEventListener('click', () => mapSystem.toggleFullMap(true));

  if (hudToggleBtn) {
    hudToggleBtn.addEventListener('click', () => {
      document.body.classList.toggle('hud-minimized');
      const isMin = document.body.classList.contains('hud-minimized');
      hudToggleBtn.setAttribute('aria-pressed', String(isMin));
      hudToggleBtn.setAttribute('aria-label', isMin ? 'Show HUD' : 'Hide HUD');
      hudToggleBtn.title = isMin ? 'Show the HUD [H]' : 'Clean view: hide the HUD [H]';
      if (isMin) closePopovers();
    });
  }

  // Global keyboard shortcuts for modes (1-4), cameras (V / 5-0), and HUD (H)
  window.addEventListener('keydown', (e) => {
    if (isTypingInField(e)) return;
    switch (e.code) {
      case 'Digit1':
        selectMode('person');
        break;
      case 'Digit2':
        selectMode('car');
        break;
      case 'Digit3':
        selectMode('cyclist');
        break;
      case 'Digit4':
        selectMode('helicopter');
        break;
      case 'Digit5':
        selectCamera('chase', true);
        break;
      case 'Digit6':
        selectCamera('action', true);
        break;
      case 'Digit7':
        selectCamera('pov', true);
        break;
      case 'Digit8':
        selectCamera('fifthAve', true);
        break;
      case 'Digit9':
        selectCamera('timesSquare', true);
        break;
      case 'Digit0':
        selectCamera('chryslerGCT', true);
        break;
      case 'KeyV':
        cycleCamera(e.shiftKey ? -1 : 1);
        break;
      case 'KeyH':
        if (hudToggleBtn) hudToggleBtn.click();
        break;
      case 'KeyN':
        if (!e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) audioSystem.setEnabled(!audioSystem.enabled);
        break;
      case 'KeyB':
        if (!e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey && !mapSystem.isFullMapOpen) audioSystem.honk(controllerManager.getActiveEntity());
        break;
    }
  });

  window.addEventListener('resize', () => {
    cameraSystem.onResize(window.innerWidth, window.innerHeight);
    renderer.setSize(window.innerWidth, window.innerHeight);
    placeModeIndicator();
    if (mapSystem.isFullMapOpen) {
      mapSystem.resizeFullCanvas();
      mapSystem.renderFullMap();
    }
  });

  // Initialize the UI and chase camera around the restored player, or the default taxi on a first visit.
  selectMode(controllerManager.activeMode);
  selectCamera('chase', true);
  selectTime(WORLD === 'lagos' ? 'lagos' : 'golden');
  // the web fonts change the buttons' widths once they arrive
  if (document.fonts) document.fonts.ready.then(placeModeIndicator);
  // Phone mode with a smaller area: turn players back at its edge, facing Times Square.
  // Lagos uses the Marina bounds instead (and works on desktop too).
  const phoneEdge = WORLD === 'lagos' && marina
    ? () => marina.edge(controllerManager, touchControls, gamepadControls, cameraSystem)
    : PHONE_AREA ? () => {
    const ent = controllerManager.getActiveEntity();
    if (!ent) return;
    const dx = ent.position.x - PHONE_AREA.x, dz = ent.position.z - PHONE_AREA.z;
    const d = Math.hypot(dx, dz);
    const edge = PHONE_AREA.r - 60; // inside the last built blocks
    if (d <= edge) return;
    const k = (edge - 15) / d;
    controllerManager.teleportActiveTo(PHONE_AREA.x + dx * k, PHONE_AREA.z + dz * k, Math.atan2(-dx, -dz), ent.position.y);
    touchControls.reset();
    gamepadControls.reset();
    cameraSystem.resetForTeleport();
  } : null;
  markInit('ui');

  // The loading screen stays up while the shaders compile (precompileShaders() & the warm-up frame, see the loop) and
  // until the first frame is on screen
  if (loadingStatus) {
    loadingStatus.textContent = 'Compiling Shaders & Render Pipelines...';
  }

  // 6b. Shader pre-compilation behind the loading screen. compileAsync() builds the node graphs in slices and has the GPU
  //     process compile the pipelines in parallel, but after every 8 ms slice it waits for a rendered frame, which
  //     leaves the main thread idle about half the time while nothing else animates; several calls side by side keep
  //     it busy (warm cache: 2.1 s instead of 4.0 s). (Rendering straight away compiled ~500 pipelines one after
  //     another: ~25 s with a cold shader cache.)
  const COMPILE_POOL = 16;
  const nextTask = () => (globalThis.scheduler?.yield ? globalThis.scheduler.yield() : new Promise((resolve) => setTimeout(resolve, 0)));
  async function precompileShaders() {
    // An empty frame first: it sets up the post-processing chain, which configures the scene pass's render target
    // (MSAA samples, depth format), so the pipelines compiled below are the very ones the scene pass asks for
    scene.visible = false;
    renderPipeline.render();
    scene.visible = true;
    markInit('postFX');

    // Every visible object with frustum culling off (like the warm-up frame, see the loop). Plain meshes that share
    // a material share its shader, so one job compiles them in turn (the first build serves the rest); every
    // instanced mesh gets a build of its own unless its chunks share a pipeline
    const culled = [];
    const jobs = [];
    const jobByMaterial = new Map();
    const pipelines = new Set();
    scene.traverseVisible((o) => {
      if (o.frustumCulled) {
        culled.push(o);
        o.frustumCulled = false;
      }
      if (!o.isMesh && !o.isLine && !o.isPoints && !o.isSprite) return;
      // Use the first visible chunk: the original representative may be in an inactive tree cell. Shadow stand-ins
      // only draw in the shadow maps (the warm-up frame compiles those).
      if (o.userData.shadowProxy) return;
      const pipeline = o.userData.sharesPipelineWith || o;
      if (pipelines.has(pipeline)) return;
      pipelines.add(pipeline);
      if (o.isInstancedMesh || Array.isArray(o.material)) {
        jobs.push([o]);
        return;
      }
      let job = jobByMaterial.get(o.material);
      if (!job) {
        job = [];
        jobByMaterial.set(o.material, job);
        jobs.push(job);
      }
      job.push(o);
    });

    renderer.setRenderTarget(scenePass.renderTarget);
    renderer.setMRT(sceneMRT);
    const compile = async (object) => {
      // Each compile starts in a task of its own: compileAsync() keeps one precompilation state on the renderer,
      // which must not be mid-step for two of them in the same microtask checkpoint
      await nextTask();
      try {
        await renderer.compileAsync(object, cameraSystem.camera, scene);
      } catch (e) {
        console.warn('[compile]', e); // the warm-up frame compiles it instead
      }
    };
    let next = 0;
    let done = 0;
    const worker = async () => {
      while (next < jobs.length) {
        const job = jobs[next++];
        for (const object of job) await compile(object);
        done++;
        if (loadingStatus) {
          loadingStatus.textContent = `Compiling Shaders & Render Pipelines... ${Math.round((done / jobs.length) * 100)}%`;
        }
        setLoadingProgress(done / jobs.length);
      }
    };
    await Promise.all(Array.from({ length: COMPILE_POOL }, worker));
    renderer.setMRT(null);
    renderer.setRenderTarget(null);
    for (const o of culled) o.frustumCulled = true;
  }

  await precompileShaders();
  markInit('compile');

  // 6. Animation Loop
  let lastTime = performance.now();
  let elapsed = 0;
  let frameCount = 0;
  let fpsTimer = 0;
  let nextPlayerSave = 0;
  let warmedUp = false; // see the first frame below
  let scaleAccum = 0;
  let scaleFrames = 0;

  if (elFps) elFps.textContent = '60';

  renderer.setAnimationLoop((now) => {
    const rawDt = (now - lastTime) * 0.001;
    lastTime = now;
    const dt = Math.min(Math.max(rawDt, 0.001), 0.05);
    elapsed += dt;

    // Update 3rd-person controllers, camera, signals, traffic & vehicle collisions, building LODs, and dynamic shadow focus
    gamepadControls.update(dt);
    controllerManager.update(dt, elapsed);
    cameraSystem.update(dt, elapsed);
    streetDetails.signalClock.value = elapsed;
    trafficSystem.update(
      dt,
      elapsed,
      cameraSystem.currentPos,
      controllerManager.getActiveEntity(),
      controllerManager.activeMode,
      cameraSystem.camera
    );
    if (marina?.update) marina.update(dt, elapsed); // Lagos traffic & pedestrian matrices
    highwayTraffic.update(dt, cameraSystem.camera, controllerManager.getActiveEntity(), controllerManager.activeMode);
    if (!document.hidden && now >= nextPlayerSave) {
      savePlayerState();
      nextPlayerSave = now + 5000;
    }
    if (boroughs.update) boroughs.update(elapsed); // Roosevelt Island Tramway cabins
    cityBlocks.update(cameraSystem.currentPos.x, cameraSystem.currentPos.z);
    if (cityBlocks.updateLights) cityBlocks.updateLights(cameraSystem.camera);
    if (streetDetails.update) streetDetails.update(cameraSystem.camera);
    lightingSystem.update(cameraSystem.currentPos);
    mapSystem.update();
    audioSystem.update(dt, elapsed, cameraSystem.camera, lightingSystem.activePresetId === 'midnight');
    if (phoneEdge) phoneEdge();
    if (warmedUp && WORLD !== 'lagos') updateSceneCulling(cameraSystem.camera.position); // the warm-up frame draws every chunk

    // Render frame via TSL RenderPipeline (SSR + Bloom)
    if (!warmedUp && !PHONE) { // (phone mode: one frame of every chunk at once is more than the GPU does in time)
      // First frame = pipeline warm-up behind the loading screen, for what precompileShaders() can't reach (the shadow
      // map passes): with frustum culling off, every visible material's pipelines compile now instead of stalling the
      // first time the camera turns towards it (one chunk / shadow stand-in per shared pipeline is enough)
      const culled = [];
      const pipelines = new Set();
      scene.traverseVisible((o) => {
        const pipeline = o.userData.sharesPipelineWith || o;
        if (pipelines.has(pipeline)) return;
        pipelines.add(pipeline);
        if (o.frustumCulled) {
          culled.push(o);
          o.frustumCulled = false;
        }
      });
      renderPipeline.render();
      for (const o of culled) o.frustumCulled = true;
      markInit('warmup');
    }
    renderPipeline.render();
    // Pixel streaming: the frame is only readable in the same task as the render (no preserveDrawingBuffer)
    if (window.__STREAM_CAPTURE) window.__STREAM_CAPTURE();
    // Steer the render scale towards a 30 fps budget (33 ms): too slow -> fewer pixels, comfortable -> finer ones
    if (PHONE && warmedUp) {
      scaleAccum += Math.min(rawDt, 0.25);
      scaleFrames += 1;
      if (scaleFrames >= 30) {
        const avgFrame = scaleAccum / scaleFrames;
        scaleAccum = 0;
        scaleFrames = 0;
        if (avgFrame > 0.04 && renderScale > 0.5) {
          applyRenderScale(renderScale - 0.1);
          console.log(`[scale] ${avgFrame.toFixed(3)}s frame -> ${renderScale}`);
        } else if (avgFrame < 0.024 && renderScale < 1.0) {
          applyRenderScale(renderScale + 0.05);
          console.log(`[scale] ${avgFrame.toFixed(3)}s frame -> ${renderScale}`);
        }
      }
    }
    if (!warmedUp) {
      warmedUp = true;
      markInit('firstFrame');
      // The loading screen stays up until the GPU has got through the first frame (and the pipelines its warm-up
      // compiled), i.e. until the city is actually on screen
      const device = renderer.backend.device;
      device?.lost?.then((info) => {
        console.warn(`GPU lost: ${info.reason} ${info.message}`);
        gpuLost(audioSystem);
      });
      Promise.resolve(device && device.queue.onSubmittedWorkDone()).catch(() => {}).then(() => {
        markInit('gpu');
        console.log(`[init] ${initTimings.join(', ')}`);
        initTimings = null;
        if (loadingOverlay) loadingOverlay.classList.add('hidden');
        audioSystem.ready = true;
        setLoadingProgress(1);
        if (PROBE >= 0) {
          let frames = 0;
          const count = () => { frames++; if (!probed) requestAnimationFrame(count); };
          requestAnimationFrame(count);
          setTimeout(() => probeNext(`OK (${Math.round(frames / 10)} fps)`), 10000);
        }
      });
    }

    // Telemetry uses wall time, not the clamped simulation step, so slow frames and high-refresh displays report
    // their actual frame rate (updates DOM every 250ms).
    frameCount++;
    fpsTimer += Math.max(0, rawDt);
    if (fpsTimer >= 0.25) {
      const currentFps = Math.round(frameCount / fpsTimer);
      frameCount = 0;
      fpsTimer = 0;

      const activeEnt = controllerManager.getActiveEntity();
      const mode = controllerManager.activeMode;
      const mph = Math.round(Math.abs(activeEnt.speed) * 2.237);
      const altFt = Math.max(0, Math.round(activeEnt.position.y * 3.281));

      if (elFps) {
        elFps.textContent = String(currentFps);
        elFps.className = currentFps >= 50 ? 'fps-ok' : currentFps >= 30 ? 'fps-warn' : 'fps-bad';
      }
      if (elSpeed) elSpeed.textContent = String(mph);
      if (elSpeedMeter) elSpeedMeter.style.transform = `scaleX(${Math.min(1, mph / (topSpeedMph[mode] || 80))})`;
      document.body.classList.toggle('is-boosting', controllerManager.keys.boost && mph > 0);
      if (elAltitude) elAltitude.textContent = altFt.toLocaleString('en-US');
      // The street corner of the player on the follow cameras, of the camera itself on the scenic ones
      const where = cameraSystem.getActivePreset().category === 'follow' ? activeEnt.position : cameraSystem.currentPos;
      renderLocation(locationLabel(where.x, where.z));
    }
  });
}

if (!probed) initApp(); // (a phone test step that crashed the tab moves on without building the city again)
