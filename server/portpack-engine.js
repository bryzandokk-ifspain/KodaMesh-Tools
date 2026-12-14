const sharp = require('sharp');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');
const unzipper = require('unzipper');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const assetCache = require('./asset-cache');

const { generatePixelMeshGlb } = require('./systems/mesh-generator');
const { runSkyOverlayOnly, runBlocksOverlayOnly } = require('./overlay-engine');

const zstdCompressSync = zlib.zstdCompressSync;
const zstdDecompressSync = zlib.zstdDecompressSync;

// ============================================================
// CONFIG
// ============================================================

const VALID_SIZES = [16, 32, 64, 128, 256, 512];
const FINAL_SIZE = 1024;
const CONCURRENCY = 8;                       // CPU-side preparation (sharp / mesh generation)
const MAX_RETRIES = 2;
const RETRY_BASE_DELAY = 400;

const envInt = (name, fallback) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
};

// Keep image-processing memory low on small servers (Render's free plan has 512 MB).
sharp.cache(false);
sharp.concurrency(envInt('SHARP_CONCURRENCY', 2));

// Base URL of the Roblox Open Cloud API (overridable only for local testing).
const ROBLOX_API_BASE = String(process.env.ROBLOX_API_BASE || 'https://apis.roblox.com').replace(/\/+$/, '');

// How many uploads (create + wait-until-processed) may be in flight at once.
// A whole pack is about 55 assets, so by default nothing has to wait for a free slot.
const UPLOAD_MAX_IN_FLIGHT = envInt('UPLOAD_MAX_IN_FLIGHT', 64);

// Request budgets per rolling 60 s. Roblox limits are per API-key owner, so these
// are shared by every conversion running on this server. If your logs show
// "[ROBLOX] 429", lower them with the env vars below.
const CREATE_PER_MIN = envInt('ROBLOX_CREATE_PER_MIN', 110);
const INQUIRY_PER_MIN = envInt('ROBLOX_INQUIRY_PER_MIN', 110);
const PERMISSION_PER_MIN = envInt('ROBLOX_PERMISSION_PER_MIN', 80);
const LUAU_PER_MIN = envInt('ROBLOX_LUAU_PER_MIN', 90);

// Bump MESH_GENERATOR_VERSION whenever the mesh generator changes its output,
// otherwise cached models built by the old generator would be reused.
const MESH_GENERATOR_VERSION = 1;
const MESH_THICKNESS = 0.10;

const ASSET_POLL_ATTEMPTS = 150;
const LUAU_POLL_FIRST_DELAY = 800;
const LUAU_POLL_INTERVAL = 450;
const LUAU_POLL_ATTEMPTS = 300;

// Smart polling. The status-check budget is limited (per minute), so asking too
// early just burns it. We learn how long Roblox usually takes for images and for
// 3D models (and remember it between restarts) and ask right when it is likely done.
const LATENCY_PRIOR = { Image: 1500, Model: 4500 };
const latencyEma = {
    Image: assetCache.getMeta('latency_Image'),
    Model: assetCache.getMeta('latency_Model')
};
const latencyKey = assetType => (assetType === 'Model' ? 'Model' : 'Image');
const expectedLatency = assetType => latencyEma[latencyKey(assetType)] ?? LATENCY_PRIOR[latencyKey(assetType)];

function nextPollDelay(assetType, attempt, elapsedMs) {
    const expected = expectedLatency(assetType);
    if (attempt === 0) return Math.max(350, Math.round(expected * 0.95 - elapsedMs));
    const step = Math.min(1500, Math.max(400, Math.round(expected * 0.2)));
    return attempt < 8 ? step : Math.min(2500, step * 2);
}

function recordLatency(assetType, ms) {
    const key = latencyKey(assetType);
    const sample = Math.min(ms, LATENCY_PRIOR[key] * 3);
    const previous = latencyEma[key];
    latencyEma[key] = previous == null ? sample : Math.round(previous * 0.7 + sample * 0.3);
    assetCache.setMeta(`latency_${key}`, latencyEma[key]);
}

/**
 * Sliding-window rate limiter. Allows bursts up to `limit` requests per window
 * (Roblox limits are "N per minute", not "one every X ms") and backs off
 * automatically when Roblox answers 429.
 */
class SlidingWindowLimiter {
    constructor(limitPerWindow, windowMs = 60000) {
        this.ceiling = limitPerWindow;
        this.max = limitPerWindow;
        this.limit = limitPerWindow;
        this.windowMs = windowMs;
        this.stamps = [];
        this.queue = [];
        this.timer = null;
        this.pausedUntil = 0;
        this.recoverAt = 0;
    }

    acquire() {
        return new Promise(resolve => {
            this.queue.push(resolve);
            this._drain();
        });
    }

    penalize(waitMs) {
        const now = Date.now();
        this.pausedUntil = Math.max(this.pausedUntil, now + Math.min(Math.max(waitMs || 1000, 250), 30000));
        // Roblox just told us the real limit: it is about how many requests we got through this window.
        const observed = this.stamps.filter(t => now - t < this.windowMs).length;
        this.max = Math.max(10, Math.min(this.max, observed - 2));
        this.limit = this.max;
        this.recoverAt = now + 10 * 60 * 1000;       // probe a little higher again after 10 quiet minutes
        this._drain();
    }

    _drain() {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        const now = Date.now();
        if (this.recoverAt && now > this.recoverAt) {
            this.max = Math.min(this.ceiling, Math.ceil(this.max * 1.15));
            this.limit = this.max;
            this.recoverAt = this.max < this.ceiling ? now + 10 * 60 * 1000 : 0;
        }
        while (this.stamps.length && now - this.stamps[0] >= this.windowMs) this.stamps.shift();

        while (this.queue.length && Date.now() >= this.pausedUntil && this.stamps.length < this.limit) {
            this.stamps.push(Date.now());
            this.queue.shift()();
        }

        if (this.queue.length) {
            let wait;
            if (this.pausedUntil > now) wait = this.pausedUntil - now;
            else if (this.stamps.length >= this.limit) wait = this.stamps[this.stamps.length - this.limit] + this.windowMs - now;
            else wait = 10;
            this.timer = setTimeout(() => this._drain(), Math.max(10, wait));
        }
    }
}

class Semaphore {
    constructor(slots) {
        this.slots = slots;
        this.active = 0;
        this.waiters = [];
    }

    async run(fn) {
        if (this.active >= this.slots) await new Promise(resolve => this.waiters.push(resolve));
        else this.active++;
        try {
            return await fn();
        } finally {
            const next = this.waiters.shift();
            if (next) next();       // hand the slot straight to the next waiter
            else this.active--;
        }
    }
}

const createLimiter = new SlidingWindowLimiter(CREATE_PER_MIN);
const inquiryLimiter = new SlidingWindowLimiter(INQUIRY_PER_MIN);
const permissionLimiter = new SlidingWindowLimiter(PERMISSION_PER_MIN);
const luauLimiter = new SlidingWindowLimiter(LUAU_PER_MIN);
const uploadSlots = new Semaphore(UPLOAD_MAX_IN_FLIGHT);
const inflightUploads = new Map();

function getRetryAfterMs(error) {
    const value = error?.response?.headers?.['retry-after'];
    if (value == null) return 0;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

const UNIVERSE_ID = process.env.ROBLOX_UNIVERSE_ID || '10764746325';
const PLACE_ID = process.env.ROBLOX_PLACE_ID || '113531224892646';

// ============================================================
// MESH ROTATIONS & PATHS
// ============================================================

const ROTATION_X = 90;
const ROTATION_Y = -45;
const ROTATION_Z = 0;

const ITEMS_PATH = 'assets/minecraft/textures/items';
const WOOL_PATH = 'assets/minecraft/textures/blocks';
const SKY_PATH = 'assets/minecraft/mcpatcher/sky/world0';
const GUI_ICONS_PATH = 'assets/minecraft/textures/gui/icons.png';

const REQUIRED_IMAGES = [
    'apple_golden.png',
    'bow_pulling_0.png',
    'bow_pulling_1.png',
    'bow_pulling_2.png',
    'bow_standby.png',
    'diamond.png',
    'diamond_sword.png',
    'diamond_pickaxe.png',
    'diamond_axe.png',
    'emerald.png',
    'ender_pearl.png',
    'gold_sword.png',
    'gold_pickaxe.png',
    'gold_axe.png',
    'iron_ingot.png',
    'iron_sword.png',
    'iron_pickaxe.png',
    'iron_axe.png',
    'wood_pickaxe.png',
    'wood_sword.png',
    'wood_axe.png',
    'shears.png',
    'potion_bottle_empty.png',
    'fireball.png'
];

const WOOL_IMAGES = [
    'wool_colored_green.png',
    'wool_colored_blue.png',
    'wool_colored_orange.png',
    'wool_colored_gray.png',
    'wool_colored_cyan.png',
    'wool_colored_yellow.png',
    'wool_colored_purple.png',
    'wool_colored_red.png'
];

const WOOL_MAPPINGS = {
    'wool_colored_green.png': 'ClayGreen',
    'wool_colored_blue.png': 'ClayBlue',
    'wool_colored_orange.png': 'ClayOrange',
    'wool_colored_gray.png': 'ClayGrey',
    'wool_colored_cyan.png': 'ClayCyan',
    'wool_colored_yellow.png': 'ClayYellow',
    'wool_colored_purple.png': 'ClayPurple',
    'wool_colored_red.png': 'ClayRed'
};

const SKY_SOURCES = [
    'cloud1.png',
    'cloud2.png',
    'starfield01.png',
    'starfield02.png',
    'starfield03.png',
    'starfield04.png',
    'skybox.png',
    'skybox1.png',
    'skybox2.png',
    'skybox3.png',
    'starfield.png'
];

const SKY_MAPPINGS = {
    bottom: 'SkyBottom',
    top: 'SkyTop',
    left: 'SkyLeft',
    back: 'SkyBack',
    right: 'SkyRight',
    front: 'SkyFront'
};

const IMAGE_MAPPINGS = {
    'bow_standby.png': { mesh: ['Bow0Mesh'], texture: ['Bow0Texture'] },
    'bow_pulling_0.png': { mesh: ['Bow1Mesh'], texture: ['Bow1Texture'] },
    'bow_pulling_1.png': { mesh: ['Bow2Mesh'], texture: ['Bow2Texture'] },
    'bow_pulling_2.png': { mesh: ['Bow3Mesh'], texture: ['Bow3Texture'] },
    'diamond.png': { mesh: ['DiamondMesh'], texture: ['DiamondTexture', 'DiamondVPImage'] },
    'diamond_sword.png': { mesh: ['SwordMesh'], texture: ['DiamondSwordTexture', 'DiamondSwordVPImage'] },
    'emerald.png': { mesh: ['EmeraldMesh'], texture: ['EmeraldTexture', 'EmeraldVPImage'] },
    'ender_pearl.png': { mesh: ['PearlMesh'], texture: ['PearlTexture', 'PearlVPImage'] },
    'gold_sword.png': { mesh: [], texture: ['GoldSwordTexture', 'GoldSwordVPImage'] },
    'iron_sword.png': { mesh: [], texture: ['SwordTexture', 'SwordVPImage'] },
    'wood_sword.png': { mesh: [], texture: ['WoodenSwordTexture', 'WoodenSwordVPImage'] },
    'diamond_pickaxe.png': { mesh: ['PickaxeMesh'], texture: ['DiamondPickaxeTexture', 'DiamondPickaxeVPImage'] },
    'gold_pickaxe.png': { mesh: [], texture: ['GoldPickaxeTexture', 'GoldPickaxeVPImage'] },
    'iron_pickaxe.png': { mesh: [], texture: ['PickaxeTexture', 'PickaxeVPImage'] },
    'wood_pickaxe.png': { mesh: [], texture: ['WoodenPickaxeTexture', 'WoodenPickaxeVPImage'] },
    'apple_golden.png': { mesh: ['GoldAppleMesh'], texture: ['GoldAppleTexture', 'GoldAppleVPImage'] },
    'iron_ingot.png': { mesh: ['IronMesh'], texture: ['IronTexture', 'IronVPImage'] },
    'diamond_axe.png': { mesh: ['AxeMesh'], texture: ['DiamondAxeTexture', 'DiamondAxeVPImage'] },
    'gold_axe.png': { mesh: [], texture: ['GoldAxeTexture', 'GoldAxeVPImage'] },
    'iron_axe.png': { mesh: [], texture: ['AxeTexture', 'AxeVPImage'] },
    'wood_axe.png': { mesh: [], texture: ['WoodenAxeTexture', 'WoodenAxeVPImage'] },
    'shears.png': { mesh: ['ShearsMesh'], texture: ['ShearsTexture', 'ShearsVPImage'] },
    'potion_bottle_empty.png': {
        mesh: ['SpeedPotionMesh', 'JumpPotionMesh'],
        texture: ['SpeedPotionTexture', 'SpeedPotionVPImage', 'JumpPotionTexture', 'JumpPotionVPImage']
    },
    'fireball.png': { mesh: ['FireballMesh'], texture: ['FireballTexture', 'FireballVPImage'] }
};

const AUTO_SELECTED_RESOURCES = [
    ...REQUIRED_IMAGES.map(imageName => `item:${imageName}`),
    ...WOOL_IMAGES.map(woolName => `wool:${woolName}`),
    'sky',
    'crosshair'
];

// ============================================================
// BASE PACK
// ============================================================

const BASE_PACK = {
    "BlocksVPImage": "0",
    "BowVPImage": "0",
    "Bow0Mesh": "92849804961177",
    "Bow0Texture": "106315283135757",
    "Bow1Mesh": "113841984909100",
    "Bow1Texture": "117405975573361",
    "Bow2Mesh": "117114136945069",
    "Bow2Texture": "136738607219656",
    "Bow3Mesh": "83076991106180",
    "Bow3Texture": "108462418050816",
    "DefaultBowRotation": [3, 10, 0],
    "DefaultBowScale": [2.25, 2.25, 2.25],
    "DefaultBowVPImage": "125562846132623",
    "DiamondMesh": "89942433665877",
    "DiamondPickaxeTexture": "100600191665018",
    "DiamondPickaxeVPImage": "79286119024383",
    "DiamondRotation": [0, 0, -35],
    "DiamondScale": [1.75, 1.75, 1.75],
    "DiamondSwordTexture": "70607247755398",
    "DiamondSwordVPImage": "121813241620253",
    "DiamondTexture": "110971495548600",
    "DiamondVPImage": "80980212931542",
    "EmeraldMesh": "103144736944926",
    "EmeraldRotation": [0, 0, -35],
    "EmeraldScale": [1.75, 1.75, 1.75],
    "EmeraldTexture": "76814700693963",
    "EmeraldVPImage": "114574104351628",
    "GoldAppleEatingScale": [2, 2, 2],
    "GoldAppleMesh": "102080395642844",
    "GoldAppleRotation": [0, -90, 0],
    "GoldAppleScale": [2, 2, 2],
    "GoldAppleTexture": "134804404631534",
    "GoldAppleVPImage": "87840797652428",
    "GoldPickaxeTexture": "100702988360136",
    "GoldPickaxeVPImage": "93648784178538",
    "GoldSwordTexture": "128274654568144",
    "GoldSwordVPImage": "102241119116435",
    "IronMesh": "140129701237490",
    "IronRotation": [0, 0, -35],
    "IronScale": [1.5, 1.5, 1.5],
    "IronTexture": "92208499998673",
    "IronVPImage": "75536662764889",
    "PearlMesh": "0",
    "PearlTexture": "0",
    "PearlVPImage": "0",
    "PearlRotation": [0, 0, -35],
    "PickaxeMesh": "125989025789786",
    "PickaxeRotation": [0, 0, 0],
    "PickaxeScale": [2, 2, 2],
    "PickaxeTexture": "133923679754669",
    "PickaxeVPImage": "85938952726145",
    "ReducedBlockLag": true,
    "SwordBlockingRotation": [-45, 110, -30],
    "SwordBlockingScale": [2, 2, 2],
    "SwordMesh": "122647348621426",
    "SwordRotation": [0, -180, 0],
    "SwordScale": [2, 2, 2],
    "SwordTexture": "97652904601266",
    "SwordVPImage": "85738183333201",
    "WoodenPickaxeTexture": "130067289543263",
    "WoodenPickaxeVPImage": "81722050094564",
    "WoodenSwordTexture": "95597552216546",
    "WoodenSwordVPImage": "137681027313560",
    "AxeMesh": "0",
    "AxeRotation": [0, 180, 0],
    "DiamondAxeTexture": "0",
    "DiamondAxeVPImage": "0",
    "GoldAxeTexture": "0",
    "GoldAxeVPImage": "0",
    "AxeTexture": "0",
    "AxeVPImage": "0",
    "WoodenAxeTexture": "0",
    "WoodenAxeVPImage": "0",
    "ShearsMesh": "0",
    "ShearsTexture": "0",
    "ShearsVPImage": "0",
    "ShearsRotation": [0, 0, -35],
    "SpeedPotionMesh": "0",
    "SpeedPotionTexture": "0",
    "SpeedPotionVPImage": "0",
    "JumpPotionMesh": "0",
    "JumpPotionTexture": "0",
    "JumpPotionVPImage": "0",
    "FireballMesh": "0",
    "FireballTexture": "0",
    "FireballVPImage": "0",
    "ClayGreen": "0",
    "ClayBlue": "0",
    "ClayOrange": "0",
    "ClayGrey": "0",
    "ClayCyan": "0",
    "ClayYellow": "0",
    "ClayPurple": "0",
    "ClayRed": "0",
    "SkyBottom": "0",
    "SkyTop": "0",
    "SkyLeft": "0",
    "SkyBack": "0",
    "SkyRight": "0",
    "SkyFront": "0"
};

// ============================================================
// MAIN PIPELINE
// ============================================================

async function createTextureBuffer(inputPath) {
    return sharp(inputPath)
        .ensureAlpha()
        .resize(FINAL_SIZE, FINAL_SIZE, { kernel: sharp.kernel.nearest })
        .png()
        .toBuffer();
}

// The person is asked for the sky only once, even if the job has to run a second time.
function rememberSkyChoice(interaction) {
    if (typeof interaction?.selectSky !== 'function') return interaction;
    let answer = null;
    return {
        ...interaction,
        selectSky: (names, files) => {
            if (!answer) answer = Promise.resolve(interaction.selectSky(names, files));
            return answer;
        }
    };
}

async function processPackFromDownload(
    interaction,
    sourceZipBuffer,
    displayName,
    selectedResources,
    recolorHex = null,
    overlayType = null
) {
    const stableInteraction = rememberSkyChoice(interaction);
    try {
        return await runPackJob(stableInteraction, sourceZipBuffer, displayName, selectedResources, recolorHex, overlayType, false);
    } catch (error) {
        // A cached asset can disappear on Roblox's side (deleted or moderated). When the Luau
        // step fails while we were reusing cached ids, forget them and convert once more with
        // fresh uploads instead of failing every future conversion.
        if (!error?.luauFailed || !error.cachedIds?.length) throw error;
        const removed = assetCache.forgetIds(error.cachedIds);
        console.warn(`[CACHE] Luau failed while reusing cached assets. Dropped ${removed} entries and retrying.`);
        return runPackJob(stableInteraction, sourceZipBuffer, displayName, selectedResources, recolorHex, overlayType, true);
    }
}

async function runPackJob(
    interaction,
    sourceZipBuffer,
    displayName,
    selectedResources,
    recolorHex = null,
    overlayType = null,
    skipCache = false
) {
    const startedAt = Date.now();
    const marks = {};
    const mark = name => {
        marks[name] = ((Date.now() - startedAt) / 1000).toFixed(1);
    };
    const log = message => {
        if (typeof interaction?.log === 'function') interaction.log(message);
    };

    const normalizedZipBuffer = Buffer.isBuffer(sourceZipBuffer)
        ? sourceZipBuffer
        : Buffer.from(sourceZipBuffer || []);

    if (
        !Buffer.isBuffer(normalizedZipBuffer) ||
        normalizedZipBuffer.length < 4 ||
        normalizedZipBuffer[0] !== 0x50 ||
        normalizedZipBuffer[1] !== 0x4B
    ) {
        throw new Error('The downloaded attachment is not a valid ZIP file.');
    }

    const ctx = createJobContext(skipCache);

    // ------------------------------------------------------------
    // Overlay-only modes (sky / blocks)
    // ------------------------------------------------------------
    const modeOverlay = String(overlayType || '').trim().toLowerCase();
    if (modeOverlay === 'sky' || modeOverlay === 'blocks') {
        await updateProgress(interaction, 15, `Running ${modeOverlay} overlay...`);
        log(`> Overlay mode selected: ${modeOverlay} (ignoring other pack files)`);

        const uploadPngBuffer = (pngBuffer, assetDisplayName) =>
            uploadBuffer(ctx, pngBuffer, 'Image', assetDisplayName, 'image.png', 'image/png');

        const overlayJson = modeOverlay === 'sky'
            ? await runSkyOverlayOnly(normalizedZipBuffer, {
                onLog: msg => log(msg),
                onPreviews: previews => {
                    if (typeof interaction?.onPreviews === 'function') interaction.onPreviews(previews);
                },
                selectSky: async (foundNames, previews) => {
                    if (typeof interaction?.selectSky === 'function') {
                        return await interaction.selectSky(foundNames, previews);
                    }
                    return foundNames[0];
                },
                uploadPngBuffer
            })
            : await runBlocksOverlayOnly(normalizedZipBuffer, {
                onLog: msg => log(msg),
                uploadPngBuffer
            });

        await Promise.race([flushOpenUse(ctx), sleep(5000)]);
        assetCache.saveSoon?.();

        await updateProgress(interaction, 100, 'Overlay completed');
        log('> KodaMesh finished successfully');

        return {
            overlayJson,
            compressedJson: overlayJson,
            mainJson: overlayJson
        };
    }

    // ------------------------------------------------------------
    // Full PortPack
    // ------------------------------------------------------------
    const selectedSet = new Set(selectedResources || []);
    const selectedItemImages = REQUIRED_IMAGES.filter(imageName => selectedSet.has(`item:${imageName}`));
    const selectedWoolImages = WOOL_IMAGES.filter(woolName => selectedSet.has(`wool:${woolName}`));
    const skySelected = selectedSet.has('sky');
    const crosshairSelected = selectedSet.has('crosshair');

    const tempRoot = path.join(__dirname, '..', 'temp');
    fs.mkdirSync(tempRoot, { recursive: true });

    const jobId = `portpack_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const tempDir = path.join(tempRoot, jobId);
    fs.mkdirSync(tempDir, { recursive: true });

    try {
        await updateProgress(interaction, 3, `Preparing ${displayName}...`);
        const directory = await unzipper.Open.buffer(normalizedZipBuffer);

        const filesByName = new Map();
        for (const file of directory.files) {
            if (!file || !file.path) continue;
            const normalized = normalizeZipPath(file.path);
            if (normalized.endsWith('/')) continue;
            filesByName.set(normalized.toLowerCase(), file);
        }
        log('> KodaMesh opened the archive');

        const foundFiles = {};
        const missingImages = [];
        for (const imageName of selectedItemImages) {
            const file = filesByName.get(`${ITEMS_PATH}/${imageName}`.toLowerCase());
            if (!file) missingImages.push(imageName);
            else foundFiles[imageName] = file;
        }

        if (missingImages.length > 0) {
            const missingList = missingImages.join(', ');
            log(`! Missing required objects: ${missingList}`);
            throw new Error(`Missing required objects: ${missingList}`);
        }

        const availableItemImages = selectedItemImages.filter(imageName => Boolean(foundFiles[imageName]));
        log('> KodaMesh found the available assets');

        const foundWoolFiles = {};
        const missingWool = [];
        for (const woolName of selectedWoolImages) {
            const file = filesByName.get(`${WOOL_PATH}/${woolName}`.toLowerCase());
            if (file) foundWoolFiles[woolName] = file;
            else missingWool.push(woolName);
        }
        const foundWoolNames = Object.keys(foundWoolFiles);
        if (missingWool.length) log(`! ${missingWool.join(', ')} not found`);

        const foundSkyFiles = {};
        if (skySelected) {
            for (const skyName of SKY_SOURCES) {
                const file = filesByName.get(`${SKY_PATH}/${skyName}`.toLowerCase());
                if (file) foundSkyFiles[skyName] = file;
            }
        }
        const foundSkyNames = Object.keys(foundSkyFiles);

        const crosshairFile = crosshairSelected ? filesByName.get(GUI_ICONS_PATH.toLowerCase()) : null;

        // --------------------------------------------------------
        // Sky choice is asked RIGHT NOW, so the person's thinking time overlaps
        // with all the uploads below instead of being added at the end.
        // --------------------------------------------------------
        let selectedSkyName = null;
        let skyChoice = null;
        if (skySelected && foundSkyNames.length > 0) {
            log(`> KodaMesh found ${foundSkyNames.length} available sky option(s)`);
            if (foundSkyNames.length === 1 || typeof interaction?.selectSky !== 'function') {
                skyChoice = Promise.resolve(foundSkyNames[0]);
            } else {
                skyChoice = Promise.resolve().then(() => interaction.selectSky(foundSkyNames, foundSkyFiles));
            }
            skyChoice.catch(() => {});      // surfaced when we await it below
        } else if (skySelected) {
            log('! No compatible sky images were found. Sky will keep default IDs.');
        }

        const imagesDir = path.join(tempDir, 'images');
        fs.mkdirSync(imagesDir, { recursive: true });

        // --------------------------------------------------------
        // Extract everything in parallel
        // --------------------------------------------------------
        await updateProgress(interaction, 6, `Extracting ${availableItemImages.length} item textures...`);
        await Promise.all([
            ...availableItemImages.map(async imageName => {
                const buffer = await foundFiles[imageName].buffer();
                await fs.promises.writeFile(path.join(imagesDir, imageName), buffer);
            }),
            ...foundWoolNames.map(async woolName => {
                const buffer = await foundWoolFiles[woolName].buffer();
                await fs.promises.writeFile(path.join(tempDir, `wool_${sanitizeFileName(woolName)}`), buffer);
            })
        ]);

        if (recolorHex) {
            await updateProgress(interaction, 8, `Applying Hue Shift to item textures (#${recolorHex})...`);
            const recolorCfg = normalizeRecolorConfig(recolorHex);
            if (recolorCfg) {
                const targetItems = recolorCfg.items
                    ? availableItemImages.filter(imageName => recolorCfg.items.has(imageName))
                    : availableItemImages;
                await Promise.all(
                    targetItems.map(imageName => applyRecolorToPngFile(path.join(imagesDir, imageName), recolorCfg))
                );
            }
        }

        const squareTextureCandidates = [];
        for (const imageName of availableItemImages) {
            squareTextureCandidates.push({ imageName, imagePath: path.join(imagesDir, imageName), type: 'item' });
        }
        for (const woolName of foundWoolNames) {
            squareTextureCandidates.push({
                imageName: woolName,
                imagePath: path.join(tempDir, `wool_${sanitizeFileName(woolName)}`),
                type: 'wool'
            });
        }

        const invalidSquareTextures = await findInvalidSquareTextures(squareTextureCandidates);
        if (invalidSquareTextures.length > 0) {
            log(`> KodaMesh is automatically cropping ${invalidSquareTextures.map(t => t.imageName).join(', ')}`);
            const shouldCrop = await confirmCropInvalidTextures(interaction, invalidSquareTextures);
            if (!shouldCrop) {
                throw new Error('The processing was canceled because there are textures with incompatible resolution.');
            }
            await updateProgress(interaction, 10, `Trimming ${invalidSquareTextures.length} texture(s)...`);
            await Promise.all(
                invalidSquareTextures.map(texture => cropTextureToSquare(texture.imagePath, texture.targetSize))
            );
            log('> KodaMesh finished automatic PNG cropping');
        }

        mark('read');

        // --------------------------------------------------------
        // Progress bookkeeping (monotonic, shared by every parallel upload)
        // --------------------------------------------------------
        const meshRequired = availableItemImages.filter(imageName => IMAGE_MAPPINGS[imageName]?.mesh?.length > 0);
        const skyExpected = Boolean(skyChoice);
        const totalUnits = Math.max(
            1,
            availableItemImages.length + meshRequired.length + foundWoolNames.length +
            (skyExpected ? 6 : 0) + (crosshairFile ? 1 : 0)
        );
        let doneUnits = 0;
        const bump = label => {
            doneUnits++;
            return updateProgress(interaction, 12 + Math.min(1, doneUnits / totalUnits) * 78, label);
        };

        await updateProgress(interaction, 12, 'Uploading everything to Roblox in parallel...');

        // --------------------------------------------------------
        // Items: prepare (CPU) -> start uploads right away. Meshes go first because
        // they are the slowest path (upload -> Roblox processing -> Luau -> MeshId).
        // --------------------------------------------------------
        const generatedAssets = {};
        const woolAssets = {};
        const skyAssets = {};
        const modelJobs = [];
        const textureJobs = [];

        const sortedItems = [...availableItemImages].sort((a, b) =>
            Number(Boolean(IMAGE_MAPPINGS[b]?.mesh?.length)) - Number(Boolean(IMAGE_MAPPINGS[a]?.mesh?.length))
        );

        await runWithConcurrency(sortedItems, CONCURRENCY, async imageName => {
            const imagePath = path.join(imagesDir, imageName);
            const baseName = path.basename(imageName, '.png');
            const mapping = IMAGE_MAPPINGS[imageName];
            const needsMesh = mapping?.mesh?.length > 0;

            const metadata = await sharp(imagePath).metadata();
            const width = metadata.width;
            const height = metadata.height;

            if (!width || !height) throw new Error(`Could not detect the resolution of ${imageName}.`);
            if (width !== height) throw new Error(`${imageName} is not square (${width}x${height}).`);
            if (!VALID_SIZES.includes(width)) {
                throw new Error(
                    `${imageName} has resolution ${width}x${height}.\nAllowed: ${VALID_SIZES.map(x => `${x}x${x}`).join(', ')}`
                );
            }

            const sourceHash = sha256(await fs.promises.readFile(imagePath));
            generatedAssets[imageName] = { textureId: null, modelId: null };

            const texture = uploadFromSource(
                ctx,
                `TexSrc|${sourceHash}|${FINAL_SIZE}`,
                () => createTextureBuffer(imagePath),
                'Image',
                `PortPack_${baseName}_Texture_${Date.now()}`,
                `${baseName}.png`,
                'image/png'
            );

            let mesh = null;
            if (needsMesh) {
                const glbPath = path.join(tempDir, `${baseName}.glb`);
                const rotation = `${ROTATION_X},${ROTATION_Y},${ROTATION_Z}`;
                mesh = uploadFromSource(
                    ctx,
                    `ModelSrc|${sourceHash}|${rotation}|${MESH_THICKNESS}|v${MESH_GENERATOR_VERSION}`,
                    async () => {
                        await generatePixelMeshGlb({
                            imagePath,
                            outputPath: glbPath,
                            originalSize: width,
                            rotationX: ROTATION_X,
                            rotationY: ROTATION_Y,
                            rotationZ: ROTATION_Z,
                            thickness: MESH_THICKNESS
                        });
                        return fs.promises.readFile(glbPath);
                    },
                    'Model',
                    `PortPack_${baseName}_Mesh_${Date.now()}`,
                    `${baseName}.glb`,
                    'model/gltf-binary'
                );
            }

            // The CPU work is finished once both buffers exist. The uploads keep
            // running in the background while the next item gets prepared.
            await Promise.all([texture.prepared, mesh ? mesh.prepared : null]);

            if (mesh) {
                modelJobs.push(trackJob(mesh.done.then(async modelId => {
                    generatedAssets[imageName].modelId = String(modelId);
                    await bump(`Mesh ${imageName}`);
                })));
            }

            textureJobs.push(trackJob(texture.done.then(async textureId => {
                generatedAssets[imageName].textureId = String(textureId);
                await bump(`Texture ${imageName}`);
            })));
        });
        mark('prepared');

        // --------------------------------------------------------
        // Everything else starts now and runs alongside the items
        // --------------------------------------------------------
        const woolFlow = Promise.all(foundWoolNames.map(async woolName => {
            const woolPath = path.join(tempDir, `wool_${sanitizeFileName(woolName)}`);
            const sourceHash = sha256(await fs.promises.readFile(woolPath));
            const field = WOOL_MAPPINGS[woolName];
            const textureId = await uploadFromSource(
                ctx,
                `TexSrc|${sourceHash}|${FINAL_SIZE}`,
                () => createTextureBuffer(woolPath),
                'Image',
                `PortPack_${field}_${Date.now()}`,
                `${field}.png`,
                'image/png'
            ).done;
            woolAssets[woolName] = { field, textureId: String(textureId) };
            await bump(`Wool ${woolName}`);
        }));

        let crosshairTextureId = null;
        const crosshairFlow = (async () => {
            if (!crosshairSelected) return;
            if (!crosshairFile) {
                await updateProgress(interaction, 12, 'Selected crosshair but gui/icons.png does not exist. Continuing..');
                return;
            }
            const iconsBuffer = await crosshairFile.buffer();
            const iconsMetadata = await sharp(iconsBuffer).metadata();
            if (!iconsMetadata.width || !iconsMetadata.height) {
                throw new Error('Could not read the resolution of gui/icons.png.');
            }
            const crosshairCrop = detectCrosshairCrop(iconsMetadata.width, iconsMetadata.height);
            const crosshairBuffer = await sharp(iconsBuffer)
                .extract(crosshairCrop)
                .resize(FINAL_SIZE, FINAL_SIZE, { kernel: sharp.kernel.nearest })
                .png()
                .toBuffer();
            crosshairTextureId = String(
                await uploadBuffer(ctx, crosshairBuffer, 'Image', `PortPack_Crosshair_${Date.now()}`, 'crosshair.png', 'image/png')
            );
            await bump('Crosshair');
        })();

        const skyFlow = (async () => {
            if (!skyChoice) return;

            selectedSkyName = await skyChoice;
            if (!selectedSkyName || !foundSkyFiles[selectedSkyName]) {
                throw new Error('No valid sky was selected.');
            }

            let skyBuffer = await foundSkyFiles[selectedSkyName].buffer();

            const skyRecolorCfg = normalizeRecolorConfig(recolorHex);
            const shouldRecolorSky = Boolean(skyRecolorCfg) && (!skyRecolorCfg.items || skyRecolorCfg.items.has('sky'));
            if (shouldRecolorSky) {
                const skySourcePath = path.join(tempDir, `sky_source_${sanitizeFileName(selectedSkyName)}`);
                await fs.promises.writeFile(skySourcePath, skyBuffer);
                await applyRecolorToPngFile(skySourcePath, skyRecolorCfg);
                skyBuffer = await fs.promises.readFile(skySourcePath);
            }

            const skyMetadata = await sharp(skyBuffer).metadata();
            if (!skyMetadata.width || !skyMetadata.height) {
                throw new Error(`Could not detect the sky resolution ${selectedSkyName}.`);
            }
            if (skyMetadata.width % 3 !== 0 || skyMetadata.height % 2 !== 0) {
                throw new Error(
                    `The sky ${selectedSkyName} does not have a valid 3x2 layout\nResolution found: ${skyMetadata.width}x${skyMetadata.height}`
                );
            }

            const faceWidth = Math.floor(skyMetadata.width / 3);
            const faceHeight = Math.floor(skyMetadata.height / 2);
            const skyFaces = [
                { name: 'bottom', left: 0, top: 0 },
                { name: 'top', left: 1, top: 0 },
                { name: 'left', left: 2, top: 0 },
                { name: 'back', left: 0, top: 1 },
                { name: 'right', left: 1, top: 1 },
                { name: 'front', left: 2, top: 1 }
            ];

            const skyHash = sha256(skyBuffer);

            // The sky is decoded once and every face is cut from those pixels. Decoding a big
            // sky six times (once per face) is slow and needs a lot of memory. When every face
            // is already cached it is never decoded at all.
            let skyPixels = null;
            const getSkyPixels = () => {
                if (!skyPixels) {
                    skyPixels = sharp(skyBuffer).raw().toBuffer({ resolveWithObject: true }).catch(() => {
                        throw new Error(`The sky "${selectedSkyName}" could not be read. Its PNG file looks damaged or unsupported.`);
                    });
                }
                return skyPixels;
            };

            await runWithConcurrency(skyFaces, 2, async face => {
                const field = SKY_MAPPINGS[face.name];
                const cutFace = async () => {
                    const { data, info } = await getSkyPixels();
                    return sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } })
                        .extract({
                            left: face.left * faceWidth,
                            top: face.top * faceHeight,
                            width: faceWidth,
                            height: faceHeight
                        })
                        .resize(FINAL_SIZE, FINAL_SIZE, {
                            fit: 'fill',
                            kernel: sharp.kernel.lanczos3,
                            withoutEnlargement: false
                        })
                        .png({ compressionLevel: 6, force: true })      // much faster than level 9 + adaptive filtering
                        .toBuffer();
                };

                const textureId = await uploadFromSource(
                    ctx,
                    `SkySrc|${skyHash}|${face.name}|${FINAL_SIZE}`,
                    cutFace,
                    'Image',
                    `PortPack_${field}_${Date.now()}`,
                    `${field}.png`,
                    'image/png'
                ).done;
                skyAssets[field] = String(textureId);
                await bump(`Sky ${field}`);
            });
        })();

        // Meshes: as soon as the models are processed, ONE Luau task reads every MeshId.
        let modelEntries = [];
        const itemsFlow = (async () => {
            await Promise.all(modelJobs);
            mark('models');

            modelEntries = meshRequired
                .filter(imageName => generatedAssets[imageName]?.modelId)
                .map(imageName => ({ imageName, modelId: generatedAssets[imageName].modelId }));

            // Grant permissions for what is already uploaded while Luau runs.
            ctx.openUsePromises.push(flushOpenUse(ctx));

            if (modelEntries.length > 0) {
                await updateProgress(interaction, 90, `Extracting ${modelEntries.length} MeshID in a single Roblox task`);
                const meshIds = await resolveMeshIds(ctx, modelEntries);
                for (const entry of modelEntries) {
                    const meshId = meshIds[entry.imageName];
                    if (!meshId) throw new Error(`Luau did not return MeshId for ${entry.imageName}.`);
                    generatedAssets[entry.imageName].meshId = String(meshId);
                }
            }
            mark('meshIds');

            await Promise.all(textureJobs);
        })();

        await Promise.all([itemsFlow, woolFlow, crosshairFlow, skyFlow]);

        if (Object.keys(generatedAssets).length !== availableItemImages.length) {
            throw new Error(
                `Only processed ${Object.keys(generatedAssets).length}/${availableItemImages.length} selected textures available`
            );
        }

        log('> KodaMesh converted the available assets');
        log('> Extracting MeshIDs');
        await updateProgress(interaction, 95, 'Granting access to the new assets');
        await Promise.race([
            Promise.all([flushOpenUse(ctx), ...ctx.openUsePromises]),
            sleep(5000)
        ]);

        await updateProgress(interaction, 96, 'Building Bridge Duels JSON');

        const finalPack = embedSkyIntoPack(
            buildFinalPack(generatedAssets, woolAssets, selectedResources),
            skyAssets
        );
        const jsonString = JSON.stringify(finalPack, null, 4);

        await updateProgress(interaction, 98, 'Compressing main JSON');
        const jsonBuffer = Buffer.from(jsonString, 'utf8');

        log('> KodaMesh is compressing the Main JSON');
        const compressedBuffer = zstdCompressSync(jsonBuffer, {
            params: {
                [zlib.constants.ZSTD_c_compressionLevel]: 10,
                [zlib.constants.ZSTD_c_contentSizeFlag]: 1
            }
        });

        const zstdMagic = compressedBuffer.subarray(0, 4).toString('hex');
        if (zstdMagic !== '28b52ffd') {
            throw new Error('Generated data does not have a valid Zstandard frame header.');
        }

        const verifiedJsonBuffer = zstdDecompressSync(compressedBuffer);
        if (!verifiedJsonBuffer.equals(jsonBuffer)) {
            throw new Error('Zstandard verification failed: decompressed JSON does not match the original.');
        }

        const compressedJson = JSON.stringify({
            m: null,
            t: 'buffer',
            zbase64: compressedBuffer.toString('base64')
        });

        if (Object.keys(skyAssets).length === 6) {
            log('> KodaMesh embedded the Sky IDs into the Main JSON');
        }

        mark('total');
        const seconds = marks.total;
        const summary = `${ctx.stats.creates} uploaded, ${ctx.stats.cacheHits} reused from cache, ${ctx.stats.polls} status checks`;
        console.log(`[PORTPACK] ${jobId} finished in ${seconds}s (${summary})`);
        const peakMemoryMb = Math.round(process.resourceUsage().maxRSS / 1024);
        const timing = `read ${marks.read}s, prepared ${marks.prepared}s, models ${marks.models}s, mesh ids ${marks.meshIds || marks.models}s, peak memory ${peakMemoryMb} MB`;
        console.log(`[PORTPACK] ${jobId} timing: ${timing}`);
        log(`> Finished in ${seconds}s (${summary})`);
        log(`> Timing: ${timing}`);

        await updateProgress(
            interaction,
            99,
            recolorHex ? `Finalizing recolored pack #${recolorHex}` : 'Finalizing PortPack results'
        );

        return {
            compressedJson,
            selectedSkyName,
            crosshairTextureId,
            itemCount: availableItemImages.length,
            woolCount: foundWoolNames.length,
            meshCount: modelEntries.length,
            elapsedMs: Date.now() - startedAt
        };
    } catch (error) {
        console.error('[ERROR] /portpack:', error);
        error.cachedIds = Array.from(ctx.cachedIds);
        throw error;
    } finally {
        try {
            if (fs.existsSync(tempDir)) {
                fs.rmSync(tempDir, { recursive: true, force: true });
            }
        } catch (error) {
            console.warn('[CLEANUP] Error:', error.message);
        }
    }
}

// ============================================================
// HELPERS
// ============================================================

function detectCrosshairCrop(width, height) {
    if (width >= 16 && height >= 16) {
        const scale = width / 256;
        const cellSize = Math.max(1, Math.round(16 * scale));
        return {
            left: 0,
            top: 0,
            width: Math.min(cellSize, width),
            height: Math.min(cellSize, height)
        };
    }
    return { left: 0, top: 0, width, height };
}

function getCropTargetSize(width, height) {
    const smallestSide = Math.min(Number(width), Number(height));
    const possibleSizes = VALID_SIZES.filter(size => size <= smallestSide);
    if (possibleSizes.length === 0) return null;
    return Math.max(...possibleSizes);
}

async function findInvalidSquareTextures(textures) {
    const invalid = [];
    await Promise.all(
        textures.map(async texture => {
            const metadata = await sharp(texture.imagePath).metadata();
            const width = metadata.width;
            const height = metadata.height;

            if (!width || !height) {
                throw new Error(`Could not detect the resolution of ${texture.imageName}.`);
            }

            const validSquare = width === height && VALID_SIZES.includes(width);
            if (validSquare) return;

            const targetSize = getCropTargetSize(width, height);
            if (!targetSize) {
                throw new Error(
                    `${texture.imageName} has resolution ${width}x${height} and there is no allowed resolution (${VALID_SIZES.map(size => `${size}x${size}`).join(', ')}) available through trimming.`
                );
            }

            invalid.push({ ...texture, width, height, targetSize });
        })
    );
    return invalid;
}

async function cropTextureToSquare(imagePath, targetSize) {
    const tempPath = `${imagePath}.cropping.tmp.png`;
    await sharp(imagePath)
        .extract({ left: 0, top: 0, width: targetSize, height: targetSize })
        .png()
        .toFile(tempPath);
    fs.renameSync(tempPath, imagePath);
}

async function confirmCropInvalidTextures(_context, invalidTextures) {
    return Array.isArray(invalidTextures) && invalidTextures.length > 0;
}

async function createTexture(inputPath, outputPath) {
    await sharp(inputPath)
        .ensureAlpha()
        .resize(FINAL_SIZE, FINAL_SIZE, { kernel: sharp.kernel.nearest })
        .png()
        .toFile(outputPath);
}

function buildFinalPack(generatedAssets, woolAssets, selectedResources) {
    const result = JSON.parse(JSON.stringify(BASE_PACK));
    const selectedSet = new Set(selectedResources || []);

    for (const imageName of REQUIRED_IMAGES) {
        if (!selectedSet.has(`item:${imageName}`)) continue;
        const mapping = IMAGE_MAPPINGS[imageName];
        const generated = generatedAssets[imageName];
        if (!mapping || !generated) continue;

        for (const field of mapping.mesh) {
            if (generated.meshId) result[field] = String(generated.meshId);
        }
        for (const field of mapping.texture) {
            if (generated.textureId) result[field] = String(generated.textureId);
        }
    }

    for (const woolName of Object.keys(woolAssets)) {
        if (!selectedSet.has(`wool:${woolName}`)) continue;
        const wool = woolAssets[woolName];
        if (wool?.field && wool?.textureId) {
            result[wool.field] = String(wool.textureId);
        }
    }

    return result;
}

function embedSkyIntoPack(packObj, skyAssets) {
    if (!packObj || typeof packObj !== 'object' || !skyAssets) return packObj;
    const skyFields = ['SkyBottom', 'SkyTop', 'SkyLeft', 'SkyBack', 'SkyRight', 'SkyFront'];
    for (const field of skyFields) {
        if (skyAssets[field]) packObj[field] = String(skyAssets[field]);
    }
    return packObj;
}

function extractValidSixHex(input) {
    const raw = (input && typeof input === 'object' && input.hex !== undefined)
        ? String(input.hex)
        : String(input ?? '');
    const cleaned = raw.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    if (cleaned.length === 3) return cleaned.split('').map(c => c + c).join('');
    if (cleaned.length === 8) return cleaned.slice(0, 6);
    if (cleaned.length === 6) return cleaned;
    throw new Error('Invalid color. Enter a 6-digit HEX code, for example `FF0000`.');
}

function hexToHue(hex) {
    const value = extractValidSixHex(hex);
    const r = parseInt(value.slice(0, 2), 16) / 255;
    const g = parseInt(value.slice(2, 4), 16) / 255;
    const b = parseInt(value.slice(4, 6), 16) / 255;

    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const delta = max - min;
    let hue = 0;

    if (delta !== 0) {
        if (max === r) hue = ((g - b) / delta) % 6;
        else if (max === g) hue = (b - r) / delta + 2;
        else hue = (r - g) / delta + 4;
        hue *= 60;
        if (hue < 0) hue += 360;
    }

    return { hue, normalized: value.toUpperCase() };
}

function hsvToRgb(h, s, v) {
    const c = v * s;
    const x = c * (1 - Math.abs((h / 60) % 2 - 1));
    const m = v - c;
    let rr = 0, gg = 0, bb = 0;

    if (h < 60) [rr, gg, bb] = [c, x, 0];
    else if (h < 120) [rr, gg, bb] = [x, c, 0];
    else if (h < 180) [rr, gg, bb] = [0, c, x];
    else if (h < 240) [rr, gg, bb] = [0, x, c];
    else if (h < 300) [rr, gg, bb] = [x, 0, c];
    else [rr, gg, bb] = [c, 0, x];

    return [
        Math.round((rr + m) * 255),
        Math.round((gg + m) * 255),
        Math.round((bb + m) * 255)
    ];
}

function normalizeRecolorConfig(recolorInput) {
    if (!recolorInput) return null;
    if (typeof recolorInput === 'string') {
        const cleaned = recolorInput.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
        const hex6 = cleaned.length === 3 ? cleaned.split('').map(c => c + c).join('') : cleaned.slice(0, 6);
        if (!/^[0-9A-F]{6}$/.test(hex6)) return null;
        return { hex: hex6, mode: 'tint', items: null };
    }
    if (typeof recolorInput === 'object' && recolorInput.hex !== undefined) {
        const cleaned = String(recolorInput.hex).replace(/[^0-9a-fA-F]/g, '').toUpperCase();
        const hex6 = cleaned.length === 3 ? cleaned.split('').map(c => c + c).join('') : cleaned.slice(0, 6);
        if (!/^[0-9A-F]{6}$/.test(hex6)) return null;
        return {
            hex: hex6,
            mode: String(recolorInput.mode || '').toLowerCase() === 'accent_shift' ? 'accent_shift' : 'tint',
            items: Array.isArray(recolorInput.items) ? new Set(recolorInput.items.map(String)) : null
        };
    }
    return null;
}

async function applyRecolorToPngFile(filePath, recolorCfg) {
    if (!recolorCfg) return;
    const { hue } = hexToHue(recolorCfg.hex);
    const [tr, tg, tb] = hsvToRgb(hue, 1, 1);

    const decoded = await sharp(filePath)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const data = decoded.data;
    let sumSat = 0;
    let countSat = 0;

    if (recolorCfg.mode === 'accent_shift') {
        for (let i = 0; i < data.length; i += 4) {
            if (data[i + 3] === 0) continue;
            const r = data[i] / 255;
            const g = data[i + 1] / 255;
            const b = data[i + 2] / 255;
            const max = Math.max(r, g, b);
            const min = Math.min(r, g, b);
            const sat = max === 0 ? 0 : (max - min) / max;
            sumSat += sat;
            countSat++;
        }
    }
    const avgSat = countSat > 0 ? sumSat / countSat : 0;

    for (let i = 0; i < data.length; i += 4) {
        const alpha = data[i + 3];
        if (alpha === 0) continue;

        const r = data[i] / 255;
        const g = data[i + 1] / 255;
        const b = data[i + 2] / 255;
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const delta = max - min;
        const sat = max === 0 ? 0 : delta / max;
        const val = max;

        if (recolorCfg.mode === 'accent_shift') {
            const accentFactor = sat > 0.18
                ? Math.min(1, ((sat - 0.12) / Math.max(0.25, 1 - avgSat * 0.4)))
                : 0;
            if (accentFactor > 0) {
                const [hr, hg, hb] = hsvToRgb(hue, Math.max(sat, 0.55), val);
                data[i] = Math.round(data[i] * (1 - accentFactor) + hr * accentFactor);
                data[i + 1] = Math.round(data[i + 1] * (1 - accentFactor) + hg * accentFactor);
                data[i + 2] = Math.round(data[i + 2] * (1 - accentFactor) + hb * accentFactor);
            }
        } else {
            if (sat > 0.02 || val > 0.08) {
                const effectiveSat = sat > 0.04 ? Math.max(sat, 0.65) : 0.45;
                const [hr, hg, hb] = hsvToRgb(hue, effectiveSat, Math.max(val, 0.25));
                const blend = 0.72;
                data[i] = Math.round(data[i] * (1 - blend) + hr * blend);
                data[i + 1] = Math.round(data[i + 1] * (1 - blend) + hg * blend);
                data[i + 2] = Math.round(data[i + 2] * (1 - blend) + hb * blend);
            } else {
                data[i] = Math.round(data[i] * 0.4 + tr * 0.6);
                data[i + 1] = Math.round(data[i + 1] * 0.4 + tg * 0.6);
                data[i + 2] = Math.round(data[i + 2] * 0.4 + tb * 0.6);
            }
        }
    }

    const outputPath = `${filePath}.recolor.tmp.png`;
    await sharp(data, {
        raw: { width: decoded.info.width, height: decoded.info.height, channels: 4 }
    }).png().toFile(outputPath);
    fs.renameSync(outputPath, filePath);
}

// ============================================================
// ROBLOX UPLOAD & LUAU
// ============================================================

function getRobloxCreds() {
    const apiKey = process.env.ROBLOX_API_KEY;
    const creatorId = process.env.ROBLOX_CREATOR_ID;
    const isGroup = String(process.env.ROBLOX_IS_GROUP).toLowerCase() === 'true';

    if (!apiKey || !creatorId) {
        throw new Error('ROBLOX_API_KEY or ROBLOX_CREATOR_ID are missing in .env');
    }
    return { apiKey, creatorId: String(creatorId), isGroup, creatorKey: `${isGroup ? 'g' : 'u'}${creatorId}` };
}

function createJobContext(skipCache = false) {
    return {
        skipCache,                     // true on the retry after a cache problem: always upload fresh
        pendingOpenUse: new Map(),     // assetId -> Set of cache keys (permission still to grant)
        cachedIds: new Set(),          // ids that came from the cache (to forget them if they turn out dead)
        openUsePromises: [],
        stats: { creates: 0, polls: 0, cacheHits: 0 }
    };
}

function queueOpenUse(ctx, assetId, cacheKey, alreadyGranted = false) {
    if (alreadyGranted) return;
    const id = String(assetId);
    if (!ctx.pendingOpenUse.has(id)) ctx.pendingOpenUse.set(id, new Set());
    ctx.pendingOpenUse.get(id).add(cacheKey);
}

function sha256(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function trackJob(promise) {
    promise.catch(() => {});           // never let a background rejection crash the server
    return promise;
}

/**
 * One Roblox HTTP call with rate-limit awareness:
 *  - waits for a slot in `limiter` (if any)
 *  - 429 -> honours Retry-After and shrinks the limiter's budget for a while
 *  - network errors / 5xx / 408 -> short exponential backoff
 *  - other 4xx -> fails immediately (retrying a bad request only wastes time)
 */
async function robloxRequest(limiter, fn, label, maxRetries = 3) {
    let lastError = null;
    let throttled = 0;

    for (let attempt = 0; attempt <= maxRetries;) {
        if (limiter) await limiter.acquire();
        try {
            return await fn();
        } catch (error) {
            lastError = error;
            const status = error?.response?.status;

            if (status === 429) {
                throttled++;
                const wait = getRetryAfterMs(error) || Math.min(8000, 1500 * throttled);
                console.warn(`[ROBLOX] 429 on ${label}; backing off ${wait} ms`);
                if (limiter) limiter.penalize(wait);
                else await sleep(wait);
                if (throttled > 12) break;
                continue;
            }

            const retryable = !status || status === 408 || status >= 500;
            if (!retryable || attempt >= maxRetries) break;
            await sleep(Math.min(3000, RETRY_BASE_DELAY * Math.pow(2, attempt)));
            attempt++;
        }
    }

    const status = lastError?.response?.status;
    const detail = lastError?.response?.data
        ? JSON.stringify(lastError.response.data).slice(0, 300)
        : (lastError?.message || 'Unknown error');
    throw new Error(`${label} failed${status ? ` (HTTP ${status})` : ''}: ${detail}`);
}

async function waitForOperation(ctx, apiKey, operationId, assetType, name) {
    const startedAt = Date.now();
    for (let i = 0; i < ASSET_POLL_ATTEMPTS; i++) {
        await sleep(nextPollDelay(assetType, i, Date.now() - startedAt));

        const statusRes = await robloxRequest(
            inquiryLimiter,
            () => axios.get(`${ROBLOX_API_BASE}/assets/v1/operations/${operationId}`, {
                headers: { 'x-api-key': apiKey },
                timeout: 8000
            }),
            `operation inquiry ${operationId}`,
            4
        );
        ctx.stats.polls++;

        if (statusRes.data?.done === true) {
            recordLatency(assetType, Date.now() - startedAt);
            return statusRes.data;
        }
    }
    throw new Error(`Upload timed out for ${name}.`);
}

async function createAndWait(ctx, creds, buffer, assetType, name, filename, contentType) {
    const creator = creds.isGroup ? { groupId: creds.creatorId } : { userId: creds.creatorId };

    const created = await robloxRequest(createLimiter, () => {
        const form = new FormData();
        form.append('request', JSON.stringify({
            assetType,
            displayName: name,
            description: 'Automatically generated by KodaMesh',
            creationContext: { creator }
        }));
        form.append('fileContent', buffer, { filename, contentType });

        return axios.post(`${ROBLOX_API_BASE}/assets/v1/assets`, form, {
            headers: { ...form.getHeaders(), 'x-api-key': creds.apiKey },
            maxContentLength: Infinity,
            maxBodyLength: Infinity,
            timeout: 45000
        });
    }, `upload ${assetType} ${name}`);
    ctx.stats.creates++;

    let operation = created.data;
    if (operation?.done !== true) {
        if (!operation?.path) {
            throw new Error(`Roblox did not return operation path:\n${JSON.stringify(operation)}`);
        }
        const operationId = String(operation.path).split('/').pop();
        operation = await waitForOperation(ctx, creds.apiKey, operationId, assetType, name);
    }

    if (operation.error) {
        throw new Error(`Roblox rejected ${assetType} "${name}": ${operation.error.message || JSON.stringify(operation.error)}`);
    }
    const assetId = operation.response?.assetId;
    if (!assetId) {
        throw new Error(`Roblox finished operation without assetId:\n${JSON.stringify(operation)}`);
    }
    return String(assetId);
}

/**
 * Upload a buffer to Roblox, reusing a previous upload when the exact same bytes
 * were already uploaded (cache) or are being uploaded right now (in-flight dedupe).
 */
async function uploadBuffer(ctx, buffer, assetType, name, filename, contentType) {
    const creds = getRobloxCreds();
    const key = `${creds.creatorKey}|${assetType}|${sha256(buffer)}`;

    const hit = ctx.skipCache ? null : assetCache.get(key);
    if (hit) {
        ctx.stats.cacheHits++;
        ctx.cachedIds.add(hit.id);
        queueOpenUse(ctx, hit.id, key, hit.openUse);
        return hit.id;
    }

    let promise = inflightUploads.get(key);
    if (!promise) {
        promise = uploadSlots
            .run(() => createAndWait(ctx, creds, buffer, assetType, name, filename, contentType))
            .then(id => {
                assetCache.set(key, id, false);
                return id;
            });
        inflightUploads.set(key, promise);
        const cleanup = () => inflightUploads.delete(key);
        promise.then(cleanup, cleanup);
    }

    const id = await promise;
    queueOpenUse(ctx, id, key);
    return id;
}

/**
 * Like uploadBuffer, but keyed by the SOURCE of the asset (for example the pack's
 * original PNG) so a repeated conversion skips the CPU work too, not only the upload.
 *
 * Returns two promises:
 *   prepared - the bytes are ready (resolves right away on a cache hit)
 *   done     - the asset id
 */
function uploadFromSource(ctx, sourceKey, makeBuffer, assetType, name, filename, contentType) {
    const creds = getRobloxCreds();
    const aliasKey = `${creds.creatorKey}|${sourceKey}`;

    const hit = ctx.skipCache ? null : assetCache.get(aliasKey);
    if (hit) {
        ctx.stats.cacheHits++;
        ctx.cachedIds.add(hit.id);
        queueOpenUse(ctx, hit.id, aliasKey, hit.openUse);
        return { prepared: Promise.resolve(), done: Promise.resolve(hit.id) };
    }

    const buffered = Promise.resolve().then(makeBuffer);
    const done = trackJob(buffered.then(async buffer => {
        const id = await uploadBuffer(ctx, buffer, assetType, name, filename, contentType);
        assetCache.set(aliasKey, id, false);
        queueOpenUse(ctx, id, aliasKey);
        return id;
    }));
    // Nobody may be waiting on `prepared` (callers that only need the id ignore it), and an
    // unhandled rejection would take the whole server down, so it is always tracked.
    const prepared = trackJob(buffered.then(() => undefined));
    return { prepared, done };
}

// Backwards-compatible helper: upload from a file path.
async function uploadAsset(filePath, assetType, name, onProgress = () => {}, ctx = createJobContext()) {
    const buffer = await fs.promises.readFile(filePath);
    const isGlb = path.extname(filePath).toLowerCase() === '.glb';
    const id = await uploadBuffer(
        ctx,
        buffer,
        assetType,
        name,
        path.basename(filePath),
        assetType === 'Model' ? (isGlb ? 'model/gltf-binary' : 'model/fbx') : 'image/png'
    );
    await flushOpenUse(ctx);
    if (typeof onProgress === 'function') await onProgress(1);
    return id;
}

/**
 * Grants "Open Use" (everyone can use the asset) to all pending assets in a few
 * batched requests instead of one request per asset.
 */
async function flushOpenUse(ctx) {
    try {
        if (!ctx.pendingOpenUse.size) return;
        const { apiKey } = getRobloxCreds();
        const entries = Array.from(ctx.pendingOpenUse.entries());
        ctx.pendingOpenUse.clear();

        const patch = ids => robloxRequest(
            permissionLimiter,
            () => axios.patch(
                `${ROBLOX_API_BASE}/asset-permissions-api/v1/assets/permissions`,
                {
                    subjectType: 'All',
                    subjectId: null,
                    action: 'Use',
                    requests: ids.map(id => ({ assetId: Number(id) }))
                },
                { headers: { 'x-api-key': apiKey, 'Content-Type': 'application/json' }, timeout: 10000 }
            ),
            `Open Use (${ids.length} asset${ids.length === 1 ? '' : 's'})`,
            2
        );

        const BATCH = 25;
        const parts = [];
        for (let i = 0; i < entries.length; i += BATCH) parts.push(entries.slice(i, i + BATCH));

        await Promise.all(parts.map(async part => {
            try {
                await patch(part.map(([id]) => id));
                for (const [, keys] of part) keys.forEach(key => assetCache.markOpenUse(key));
            } catch (batchError) {
                console.warn('[ROBLOX] Open Use batch failed, retrying one by one:', batchError.message);
                await Promise.all(part.map(async ([id, keys]) => {
                    try {
                        await patch([id]);
                        keys.forEach(key => assetCache.markOpenUse(key));
                    } catch (error) {
                        console.warn(`[ROBLOX] Open Use ${id}:`, error.message);
                    }
                }));
            }
        }));
    } catch (error) {
        console.warn('[ROBLOX] Open Use:', error.message);
    }
}

async function extractAllMeshIdsWithLuau(entries) {
    const apiKey = process.env.ROBLOX_API_KEY;
    if (!apiKey) throw new Error('ROBLOX_API_KEY is missing');

    const modelsLua = entries
        .map(entry => {
            const imageName = JSON.stringify(String(entry.imageName));
            const modelId = Number(entry.modelId);
            if (!Number.isFinite(modelId)) throw new Error(`Invalid ModelID for ${entry.imageName}: ${entry.modelId}`);
            return `    {\n        imageName = ${imageName},\n        modelId = ${modelId}\n    }`;
        })
        .join(',\n');

    // All models are loaded in parallel (task.spawn) instead of one after another.
    const luauScript = `
local InsertService = game:GetService("InsertService")
local HttpService = game:GetService("HttpService")

local models = {
${modelsLua}
}

local output = {}
local failures = {}
local pending = #models

for _, item in ipairs(models) do
    task.spawn(function()
        local success = false
        local result = nil

        for attempt = 1, 6 do
            success, result = pcall(function()
                local model = InsertService:LoadAsset(item.modelId)
                if not model then error("InsertService did not return Model") end
                local meshPart = model:FindFirstChildWhichIsA("MeshPart", true)
                if not meshPart then error("MeshPart not found") end
                local id = string.match(tostring(meshPart.MeshId), "%d+")
                if not id then error("Could not extract MeshID") end
                output[item.imageName] = id
            end)

            if success then break end
            if attempt < 6 then task.wait(math.min(2, 0.5 * attempt)) end
        end

        if not success then
            failures[item.imageName] = tostring(result)
        end
        pending -= 1
    end)
end

while pending > 0 do
    task.wait(0.05)
end

for name, reason in pairs(failures) do
    error(name .. ": " .. reason)
end

return HttpService:JSONEncode(output)
`;

    try {
        return await runLuauTask(apiKey, luauScript);
    } catch (error) {
        error.luauFailed = true;        // lets the caller tell a Luau problem from any other failure
        throw error;
    }
}

async function runLuauTask(apiKey, luauScript) {
    const createRes = await robloxRequest(
        luauLimiter,
        () => axios.post(
            `${ROBLOX_API_BASE}/cloud/v2/universes/${UNIVERSE_ID}/places/${PLACE_ID}/luau-execution-session-tasks`,
            { script: luauScript },
            {
                headers: { 'x-api-key': apiKey, 'Content-Type': 'application/json' },
                timeout: 20000
            }
        ),
        'Luau task creation',
        2
    );

    const taskPath = createRes.data?.path;
    if (!taskPath) throw new Error(`Roblox did not return task path:\n${JSON.stringify(createRes.data)}`);

    for (let i = 0; i < LUAU_POLL_ATTEMPTS; i++) {
        await sleep(i === 0 ? LUAU_POLL_FIRST_DELAY : LUAU_POLL_INTERVAL);

        const statusRes = await robloxRequest(
            luauLimiter,
            () => axios.get(`${ROBLOX_API_BASE}/cloud/v2/${taskPath}`, {
                headers: { 'x-api-key': apiKey },
                timeout: 8000
            }),
            `Luau task status ${i + 1}`,
            4
        );

        const data = statusRes.data;
        if (data?.state === 'COMPLETE') {
            const raw = data?.output?.results?.[0];
            if (raw === undefined || raw === null) throw new Error('Luau finished but did not return MeshIDs');

            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (!parsed || typeof parsed !== 'object') throw new Error('Luau response is not a valid object');
            return parsed;
        }

        if (data?.state === 'FAILED' || data?.state === 'CANCELLED') {
            throw new Error(`Luau failed: ${data?.error?.message || JSON.stringify(data?.error || data)}`);
        }
    }

    throw new Error('Timeout expired in Luau');
}

/** MeshIds for the given models: cached ones are reused, the rest come from ONE Luau task. */
async function resolveMeshIds(ctx, entries) {
    const { creatorKey } = getRobloxCreds();
    const result = {};
    const toExtract = [];

    for (const entry of entries) {
        const key = `${creatorKey}|Mesh|${entry.modelId}`;
        const hit = ctx.skipCache ? null : assetCache.get(key);
        if (hit) {
            result[entry.imageName] = hit.id;
            ctx.stats.cacheHits++;
            ctx.cachedIds.add(hit.id);
            queueOpenUse(ctx, hit.id, key, hit.openUse);
        } else {
            toExtract.push({ ...entry, key });
        }
    }

    if (toExtract.length > 0) {
        const parsed = await extractAllMeshIdsWithLuau(toExtract);
        for (const entry of toExtract) {
            const meshId = parsed[entry.imageName];
            if (!meshId) throw new Error(`Luau did not return MeshId for ${entry.imageName}.`);
            result[entry.imageName] = String(meshId);
            assetCache.set(entry.key, meshId, false);
            queueOpenUse(ctx, meshId, entry.key);
        }
    }

    return result;
}

async function runWithConcurrency(items, concurrency, worker) {
    let nextIndex = 0;
    let firstError = null;

    async function runner() {
        while (true) {
            const index = nextIndex++;
            if (index >= items.length) return;
            try {
                await worker(items[index], index);
            } catch (error) {
                if (!firstError) firstError = error;
                return;
            }
        }
    }

    const workers = Math.min(concurrency, items.length);
    await Promise.all(Array.from({ length: workers }, () => runner()));
    if (firstError) throw firstError;
}

function normalizeZipPath(filePath) {
    return String(filePath)
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\/+/g, '/');
}

function sanitizeFileName(name) {
    return String(name).replace(/[^a-zA-Z0-9._-]/g, '_');
}

async function retryOperation(operation, label, maxRetries = MAX_RETRIES) {
    let lastError = null;
    const attempts = Math.max(maxRetries, 5);

    for (let attempt = 0; attempt <= attempts; attempt++) {
        try {
            return await operation();
        } catch (error) {
            lastError = error;
            const status = error?.response?.status;
            const retryAfter = getRetryAfterMs(error);
            if (attempt >= attempts) break;

            const exponentialDelay = Math.min(60000, 5000 * Math.pow(2, attempt));
            const delay = status === 429
                ? (retryAfter > 0 ? retryAfter : exponentialDelay)
                : Math.min(30000, RETRY_BASE_DELAY * Math.pow(2, attempt));
            await sleep(delay);
        }
    }

    throw new Error(`${label} failed after ${attempts + 1} attempts\n\n${lastError?.message || 'Unknown error'}`);
}

async function updateProgress(context, percent, status) {
    const safePercent = Math.max(0, Math.min(100, Math.round(percent)));
    if (typeof context?.progress === 'function') {
        await context.progress({ percent: safePercent, status: String(status || '') });
    }
    return true;
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function portPack(
    zipBuffer,
    displayName,
    onProgress = () => {},
    recolorHex = null,
    onLog = () => {},
    onSkySelection = null,
    options = {}
) {
    if (!Buffer.isBuffer(zipBuffer)) zipBuffer = Buffer.from(zipBuffer || []);
    if (zipBuffer.length < 4 || zipBuffer[0] !== 0x50 || zipBuffer[1] !== 0x4b) {
        throw new Error('The uploaded file is not a valid ZIP archive.');
    }

    const context = {
        user: { id: 'web-client' },
        progress: onProgress,
        log: onLog,
        selectSky: onSkySelection,
        onPreviews: typeof options?.onPreviews === 'function' ? options.onPreviews : null
    };

    return processPackFromDownload(
        context,
        zipBuffer,
        String(displayName || 'resourcepack.zip'),
        AUTO_SELECTED_RESOURCES,
        recolorHex,
        options?.overlayType || null
    );
}

module.exports = { portPack };
