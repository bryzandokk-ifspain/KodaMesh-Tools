const sharp = require('sharp');
const fs = require('fs');
const path = require('path');
const os = require('os');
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

const VALID_SIZES = [16, 32, 64, 128, 256, 512];
const FINAL_SIZE = 1024;
const CONCURRENCY = 8;
const MAX_RETRIES = 2;
const RETRY_BASE_DELAY = 400;

const envInt = (name, fallback) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
};

sharp.cache(false);
sharp.concurrency(envInt('SHARP_CONCURRENCY', 2));

const ROBLOX_API_BASE = String(process.env.ROBLOX_API_BASE || 'https://apis.roblox.com').replace(/\/+$/, '');
const UPLOAD_MAX_IN_FLIGHT = envInt('UPLOAD_MAX_IN_FLIGHT', 64);

const CREATE_PER_MIN = envInt('ROBLOX_CREATE_PER_MIN', 110);
const INQUIRY_PER_MIN = envInt('ROBLOX_INQUIRY_PER_MIN', 110);
const PERMISSION_PER_MIN = envInt('ROBLOX_PERMISSION_PER_MIN', 80);
const LUAU_PER_MIN = envInt('ROBLOX_LUAU_PER_MIN', 90);

const MESH_GENERATOR_VERSION = 1;
const MESH_THICKNESS = 0.10;

const ASSET_POLL_ATTEMPTS = 150;
const LUAU_POLL_FIRST_DELAY = 600;
const LUAU_POLL_INTERVAL = 400;
const LUAU_POLL_ATTEMPTS = 300;

const LATENCY_PRIOR = { Image: 1500, Model: 4500 };
const latencyEma = {
    Image: assetCache.getMeta('latency_Image'),
    Model: assetCache.getMeta('latency_Model')
};
const latencyKey = assetType => (assetType === 'Model' ? 'Model' : 'Image');
const expectedLatency = assetType => latencyEma[latencyKey(assetType)] ?? LATENCY_PRIOR[latencyKey(assetType)];

function nextPollDelay(assetType, attempt, elapsedMs) {
    const expected = expectedLatency(assetType);
    if (attempt === 0) return Math.max(300, Math.round(expected * 0.9 - elapsedMs));
    const step = Math.min(1200, Math.max(350, Math.round(expected * 0.2)));
    return attempt < 8 ? step : Math.min(2200, step * 2);
}

function recordLatency(assetType, ms) {
    const key = latencyKey(assetType);
    const sample = Math.min(ms, LATENCY_PRIOR[key] * 3);
    const previous = latencyEma[key];
    latencyEma[key] = previous == null ? sample : Math.round(previous * 0.7 + sample * 0.3);
    assetCache.setMeta(`latency_${key}`, latencyEma[key]);
}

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
        const observed = this.stamps.filter(t => now - t < this.windowMs).length;
        this.max = Math.max(10, Math.min(this.max, observed - 2));
        this.limit = this.max;
        this.recoverAt = now + 10 * 60 * 1000;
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
            if (next) next();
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

const ROTATION_X = 90;
const ROTATION_Y = -45;
const ROTATION_Z = 0;

const ITEMS_PATH = 'assets/minecraft/textures/items';
const WOOL_PATH = 'assets/minecraft/textures/blocks';
const SKY_PATH = 'assets/minecraft/mcpatcher/sky/world0';
const GUI_ICONS_PATH = 'assets/minecraft/textures/gui/icons.png';

const REQUIRED_IMAGES = [
    'apple_golden.png', 'bow_pulling_0.png', 'bow_pulling_1.png', 'bow_pulling_2.png',
    'bow_standby.png', 'diamond.png', 'diamond_sword.png', 'diamond_pickaxe.png',
    'diamond_axe.png', 'emerald.png', 'ender_pearl.png', 'gold_sword.png',
    'gold_pickaxe.png', 'gold_axe.png', 'iron_ingot.png', 'iron_sword.png',
    'iron_pickaxe.png', 'iron_axe.png', 'wood_pickaxe.png', 'wood_sword.png',
    'wood_axe.png', 'shears.png', 'potion_bottle_empty.png', 'fireball.png'
];

const WOOL_IMAGES = [
    'wool_colored_green.png', 'wool_colored_blue.png', 'wool_colored_orange.png',
    'wool_colored_gray.png', 'wool_colored_cyan.png', 'wool_colored_yellow.png',
    'wool_colored_purple.png', 'wool_colored_red.png'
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
    'cloud1.png', 'cloud2.png', 'starfield01.png', 'starfield02.png',
    'starfield03.png', 'starfield04.png', 'skybox.png', 'skybox1.png',
    'skybox2.png', 'skybox3.png', 'starfield.png'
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

// "Change texture swords": stone_sword replaces iron_sword in the Sword fields,
// iron_sword moves to the GoldSword fields, and gold_sword is not used.
const SWAPPED_SWORD_MAPPINGS = {
    'stone_sword.png': IMAGE_MAPPINGS['iron_sword.png'],
    'iron_sword.png': IMAGE_MAPPINGS['gold_sword.png']
};

const AUTO_SELECTED_RESOURCES = [
    ...REQUIRED_IMAGES.map(imageName => `item:${imageName}`),
    ...WOOL_IMAGES.map(woolName => `wool:${woolName}`),
    'sky',
    'crosshair'
];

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

async function createTextureBuffer(inputPath) {
    return sharp(inputPath)
        .ensureAlpha()
        .resize(FINAL_SIZE, FINAL_SIZE, { kernel: sharp.kernel.nearest })
        .png()
        .toBuffer();
}

// Fast standalone Studio upload for Texture Creator or Mesh Creator (<10s)
async function uploadStudioAssetBuffer(pngBuffer, { mode = 'texture', gridSize = 16 } = {}) {
    const sizeNum = Number(gridSize);
    if (!VALID_SIZES.includes(sizeNum)) {
        throw new Error(`Invalid grid size ${gridSize}. Allowed: ${VALID_SIZES.join(', ')}`);
    }
    const normalizedMode = String(mode).toLowerCase() === 'mesh' ? 'mesh' : 'texture';
    const ctx = createJobContext(false);
    const ts = Date.now();
    const sourceHash = sha256(pngBuffer);

    const texturePromise = uploadFromSource(
        ctx,
        `StudioTex|${sourceHash}|${FINAL_SIZE}`,
        () => sharp(pngBuffer)
            .ensureAlpha()
            .resize(FINAL_SIZE, FINAL_SIZE, { kernel: sharp.kernel.nearest })
            .png({ compressionLevel: 6 })
            .toBuffer(),
        'Image',
        `Studio_${sizeNum}_Tex_${ts}`,
        `studio_${sizeNum}.png`,
        'image/png'
    ).done;

    if (normalizedMode === 'texture') {
        const textureId = String(await texturePromise);
        await Promise.race([flushOpenUse(ctx), sleep(4000)]);
        assetCache.saveSoon?.();
        return { textureId, meshId: null };
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodamesh-studio-'));
    const imgPath = path.join(tmpDir, 'source.png');
    const glbPath = path.join(tmpDir, 'mesh.glb');

    try {
        await fs.promises.writeFile(imgPath, pngBuffer);
        const meshIdPromise = uploadFromSource(
            ctx,
            `StudioModel|${sourceHash}|${ROTATION_X},${ROTATION_Y},${ROTATION_Z}|${MESH_THICKNESS}|v${MESH_GENERATOR_VERSION}`,
            async () => {
                await generatePixelMeshGlb({
                    imagePath: imgPath,
                    outputPath: glbPath,
                    originalSize: sizeNum,
                    rotationX: ROTATION_X,
                    rotationY: ROTATION_Y,
                    rotationZ: ROTATION_Z,
                    thickness: MESH_THICKNESS
                });
                return fs.promises.readFile(glbPath);
            },
            'Model',
            `Studio_${sizeNum}_Mesh_${ts}`,
            `studio_${sizeNum}.glb`,
            'model/gltf-binary'
        ).done;

        const [textureId, modelId] = await Promise.all([texturePromise, meshIdPromise]);
        const meshIds = await resolveMeshIds(ctx, [{ imageName: 'studio_mesh', modelId: String(modelId) }]);
        const meshContentId = String(meshIds.studio_mesh || modelId);
        await Promise.race([flushOpenUse(ctx), sleep(4000)]);
        assetCache.saveSoon?.();

        return {
            textureId: String(textureId),
            meshId: meshContentId
        };
    } finally {
        try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch (_) {}
    }
}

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
                uploadPngBuffer,
                woolToClay: Boolean(interaction?.woolToClay)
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

    const selectedSet = new Set(selectedResources || []);
    const changeSwords = Boolean(interaction?.changeSwords);
    const imageMappings = changeSwords ? { ...IMAGE_MAPPINGS, ...SWAPPED_SWORD_MAPPINGS } : IMAGE_MAPPINGS;
    const selectedItemImages = REQUIRED_IMAGES
        .filter(imageName => selectedSet.has(`item:${imageName}`))
        .map(imageName => (changeSwords && imageName === 'gold_sword.png' ? 'stone_sword.png' : imageName));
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
            log(`! Missing objects, using default IDs: ${missingList}`);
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

        let selectedSkyName = null;
        let skyChoice = null;
        if (skySelected && foundSkyNames.length > 0) {
            log(`> KodaMesh found ${foundSkyNames.length} available sky option(s)`);
            if (foundSkyNames.length === 1 || typeof interaction?.selectSky !== 'function') {
                skyChoice = Promise.resolve(foundSkyNames[0]);
            } else {
                skyChoice = Promise.resolve().then(() => interaction.selectSky(foundSkyNames, foundSkyFiles));
            }
            skyChoice.catch(() => {});
        } else if (skySelected) {
            log('! No compatible sky images were found. Sky will keep default IDs.');
        }

        const imagesDir = path.join(tempDir, 'images');
        fs.mkdirSync(imagesDir, { recursive: true });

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
                // stone_sword takes the place of gold_sword, so it follows that checkbox.
                const targetItems = recolorCfg.items
                    ? availableItemImages.filter(imageName =>
                        recolorCfg.items.has(imageName === 'stone_sword.png' ? 'gold_sword.png' : imageName))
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

        const meshRequired = availableItemImages.filter(imageName => imageMappings[imageName]?.mesh?.length > 0);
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

        const generatedAssets = {};
        const woolAssets = {};
        const skyAssets = {};
        const modelJobs = [];
        const textureJobs = [];

        const sortedItems = [...availableItemImages].sort((a, b) =>
            Number(Boolean(imageMappings[b]?.mesh?.length)) - Number(Boolean(imageMappings[a]?.mesh?.length))
        );

        await runWithConcurrency(sortedItems, CONCURRENCY, async imageName => {
            const imagePath = path.join(imagesDir, imageName);
            const baseName = path.basename(imageName, '.png');
            const mapping = imageMappings[imageName];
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

            await Promise.all(skyFaces.map(async face => {
                const faceBuffer = await sharp(skyBuffer)
                    .extract({ left: face.left * faceWidth, top: face.top * faceHeight, width: faceWidth, height: faceHeight })
                    .resize(FINAL_SIZE, FINAL_SIZE, { kernel: sharp.kernel.nearest })
                    .png()
                    .toBuffer();
                const textureId = await uploadBuffer(
                    ctx,
                    faceBuffer,
                    'Image',
                    `PortPack_Sky_${face.name}_${Date.now()}`,
                    `sky_${face.name}.png`,
                    'image/png'
                );
                skyAssets[face.name] = String(textureId);
                await bump(`Sky ${face.name}`);
            }));
        })();

        await Promise.all([...modelJobs, ...textureJobs, woolFlow, crosshairFlow, skyFlow]);
        mark('uploaded');

        const meshItems = availableItemImages
            .filter(imageName => imageMappings[imageName]?.mesh?.length > 0 && generatedAssets[imageName]?.modelId)
            .map(imageName => ({ imageName, modelId: generatedAssets[imageName].modelId }));

        const meshIds = await resolveMeshIds(ctx, meshItems);
        mark('meshes');

        const packData = { ...BASE_PACK };
        for (const imageName of availableItemImages) {
            const mapping = imageMappings[imageName];
            const asset = generatedAssets[imageName];
            if (!mapping || !asset) continue;
            for (const field of mapping.texture) {
                if (asset.textureId) packData[field] = asset.textureId;
            }
            for (const field of mapping.mesh) {
                const meshId = meshIds[imageName];
                if (meshId) packData[field] = meshId;
            }
        }
        for (const woolName of foundWoolNames) {
            const wool = woolAssets[woolName];
            if (wool?.field && wool.textureId) packData[wool.field] = wool.textureId;
        }
        for (const [face, field] of Object.entries(SKY_MAPPINGS)) {
            if (skyAssets[face]) packData[field] = skyAssets[face];
        }
        if (crosshairTextureId) packData.Crosshair = crosshairTextureId;

        const assetIdsToShare = [];
        for (const imageName of availableItemImages) {
            const asset = generatedAssets[imageName];
            if (asset?.textureId) assetIdsToShare.push(asset.textureId);
            if (asset?.modelId) assetIdsToShare.push(asset.modelId);
        }
        for (const woolName of foundWoolNames) {
            if (woolAssets[woolName]?.textureId) assetIdsToShare.push(woolAssets[woolName].textureId);
        }
        for (const face of Object.keys(SKY_MAPPINGS)) {
            if (skyAssets[face]) assetIdsToShare.push(skyAssets[face]);
        }
        if (crosshairTextureId) assetIdsToShare.push(crosshairTextureId);

        const uniqueAssetIds = [...new Set(assetIdsToShare.map(String))];
        if (uniqueAssetIds.length > 0) {
            await updateProgress(interaction, 92, 'Sharing generated assets in Roblox...');
            // Wait 5 s at most; whatever is left finishes in the background.
            const pending = [...uniqueAssetIds, ...ctx.openUse];
            ctx.openUse.clear();
            await Promise.race([grantAssetPermissions(pending, interaction), sleep(5000)]);
        }
        mark('permissions');

        await updateProgress(interaction, 96, 'Creating compressed JSON...');
        const packDataJson = JSON.stringify(packData);
        const compressedBytes = zstdCompressSync(Buffer.from(packDataJson, 'utf8'));
        const compressedJson = JSON.stringify({
            m: null,
            t: 'buffer',
            zbase64: compressedBytes.toString('base64')
        });

        await Promise.race([flushOpenUse(ctx), sleep(5000)]);
        assetCache.saveSoon?.();
        mark('flush');

        const { hit, miss } = ctx;
        const total = hit + miss;
        const pct = total ? Math.round((hit / total) * 100) : 0;
        const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
        console.log(
            `[TIMING] ${displayName}: ${elapsed}s | cache ${hit}/${total} (${pct}%) | ` +
            Object.entries(marks).map(([k, v]) => `${k} ${v}s`).join(' ')
        );

        await updateProgress(interaction, 100, 'PortPack completed');
        log('> KodaMesh finished successfully');

        return { compressedJson, packData };
    } finally {
        try {
            fs.rmSync(tempDir, { recursive: true, force: true });
        } catch (_) {}
    }
}

function createJobContext(skipCache) {
    return {
        skipCache,
        hit: 0,
        miss: 0,
        cachedIds: new Set(),
        openUse: new Set(),
        jobs: new Set()
    };
}

function trackJob(promise) {
    const wrapped = Promise.resolve(promise).catch(() => {});
    return wrapped;
}

async function flushOpenUse(ctx) {
    if (!ctx?.openUse?.size) return;
    const ids = [...ctx.openUse];
    ctx.openUse.clear();
    await grantAssetPermissions(ids, null);
}

function uploadFromSource(ctx, cacheKey, buildBuffer, assetType, assetDisplayName, fileName, contentType) {
    const cached = !ctx.skipCache && assetCache.get(cacheKey)?.id;
    if (cached) {
        ctx.hit++;
        ctx.cachedIds.add(String(cached));
        return { prepared: Promise.resolve(), done: Promise.resolve(String(cached)) };
    }

    const prepared = Promise.resolve().then(buildBuffer);
    const done = prepared.then(buffer => {
        ctx.miss++;
        return uploadBuffer(ctx, buffer, assetType, assetDisplayName, fileName, contentType, cacheKey);
    });
    return { prepared, done };
}

async function uploadBuffer(ctx, buffer, assetType, assetDisplayName, fileName, contentType, cacheKey = null) {
    const key = cacheKey || `${assetType}|${sha256(buffer)}`;
    if (!ctx.skipCache) {
        const cached = assetCache.get(key)?.id;
        if (cached) {
            ctx.hit++;
            ctx.cachedIds.add(String(cached));
            return String(cached);
        }
    }

    const existing = inflightUploads.get(key);
    if (existing) {
        const id = await existing;
        ctx.openUse.add(String(id));
        return String(id);
    }

    const promise = uploadSlots.run(() => uploadBufferUncached(buffer, assetType, assetDisplayName, fileName, contentType))
        .then(id => {
            assetCache.set(key, String(id));
            return String(id);
        })
        .finally(() => inflightUploads.delete(key));

    inflightUploads.set(key, promise);
    const id = await promise;
    ctx.openUse.add(String(id));
    return String(id);
}

async function uploadBufferUncached(buffer, assetType, assetDisplayName, fileName, contentType) {
    const apiKey = process.env.ROBLOX_API_KEY;
    const creatorId = process.env.ROBLOX_CREATOR_ID || process.env.ROBLOX_USER_ID;
    const isGroup = String(process.env.ROBLOX_IS_GROUP || '').trim().toLowerCase() === 'true';
    if (!apiKey) throw new Error('ROBLOX_API_KEY is missing in .env');
    if (!creatorId) throw new Error('ROBLOX_CREATOR_ID is missing in .env');

    const url = `${ROBLOX_API_BASE}/assets/v1/assets`;
    const requestPayload = {
        assetType,
        displayName: assetDisplayName,
        description: 'Generated by KodaMesh PortPack',
        creationContext: {
            creator: isGroup ? { groupId: String(creatorId) } : { userId: String(creatorId) }
        }
    };

    const submittedAt = Date.now();
    let operationId = null;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        try {
            const form = new FormData();
            form.append('request', JSON.stringify(requestPayload));
            form.append('fileContent', buffer, { filename: fileName, contentType });

            await createLimiter.acquire();
            const response = await axios.post(url, form, {
                headers: {
                    'x-api-key': apiKey,
                    ...form.getHeaders()
                },
                maxBodyLength: Infinity,
                maxContentLength: Infinity,
                timeout: 120000
            });

            operationId = response.data?.operationId;
            if (response.data?.done && response.data?.response?.assetId) {
                recordLatency(assetType, Date.now() - submittedAt);
                return String(response.data.response.assetId);
            }
            if (!operationId) throw new Error(`Roblox did not return operationId for ${assetDisplayName}`);
            break;
        } catch (error) {
            const status = error.response?.status;
            const retryable = status === 429 || (status >= 500 && status < 600) || !status;
            if (status === 429) createLimiter.penalize(getRetryAfterMs(error));
            if (!retryable || attempt === MAX_RETRIES) throw error;
            await sleep(Math.max(getRetryAfterMs(error), RETRY_BASE_DELAY * (attempt + 1)));
        }
    }

    const opUrl = `${ROBLOX_API_BASE}/assets/v1/operations/${operationId}`;
    for (let attempt = 0; attempt < ASSET_POLL_ATTEMPTS; attempt++) {
        await sleep(nextPollDelay(assetType, attempt, Date.now() - submittedAt));
        try {
            await inquiryLimiter.acquire();
            const response = await axios.get(opUrl, {
                headers: { 'x-api-key': apiKey },
                timeout: 30000
            });
            if (response.data?.done) {
                if (response.data.error) {
                    throw new Error(`Roblox operation failed: ${JSON.stringify(response.data.error)}`);
                }
                const assetId = response.data.response?.assetId;
                if (!assetId) throw new Error(`Operation completed without assetId for ${assetDisplayName}`);
                recordLatency(assetType, Date.now() - submittedAt);
                return String(assetId);
            }
        } catch (error) {
            const status = error.response?.status;
            if (status === 429) inquiryLimiter.penalize(getRetryAfterMs(error));
            if (status && status !== 429 && status < 500) throw error;
        }
    }

    throw new Error(`Timeout waiting for Roblox asset creation: ${assetDisplayName}`);
}

async function resolveMeshIds(ctx, meshItems) {
    const results = {};
    if (!meshItems.length) return results;

    const apiKey = process.env.ROBLOX_API_KEY;
    if (!apiKey) throw new Error('ROBLOX_API_KEY is missing in .env');

    const pending = [];
    for (const item of meshItems) {
        const key = `MeshContent|${item.modelId}`;
        const cached = !ctx.skipCache && assetCache.get(key)?.id;
        if (cached) {
            ctx.hit++;
            ctx.cachedIds.add(String(cached));
            results[item.imageName] = String(cached);
        } else {
            ctx.miss++;
            pending.push(item);
        }
    }
    if (!pending.length) return results;

    const startedAt = Date.now();
    const lines = pending.map((item, idx) =>
        `local ok, m = pcall(function() return game:GetService("InsertService"):LoadAsset(${item.modelId}) end); ` +
        `if ok and m then local p = m:FindFirstChildWhichIsA("MeshPart", true); ` +
        `if p then print("MESH_ID_${idx}="..tostring(p.MeshId)) end end`
    ).join('\n');

    const script = `
local AssetService = game:GetService("AssetService")
${lines}
`;

    let taskPath = null;
    const execUrl = `${ROBLOX_API_BASE}/cloud/v2/universes/${UNIVERSE_ID}/places/${PLACE_ID}/luau-execution-session-tasks`;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        try {
            await luauLimiter.acquire();
            const res = await axios.post(execUrl, { script }, {
                headers: {
                    'x-api-key': apiKey,
                    'Content-Type': 'application/json'
                },
                timeout: 30000
            });
            taskPath = res.data?.path;
            if (!taskPath) throw new Error('Roblox did not return Luau execution task path');
            break;
        } catch (error) {
            const status = error.response?.status;
            if (status === 429) luauLimiter.penalize(getRetryAfterMs(error));
            if (attempt === MAX_RETRIES) throw error;
            await sleep(RETRY_BASE_DELAY * (attempt + 1));
        }
    }

    const pollUrl = `${ROBLOX_API_BASE}/cloud/v2/${taskPath}`;
    let logsText = '';

    for (let attempt = 0; attempt < LUAU_POLL_ATTEMPTS; attempt++) {
        await sleep(attempt === 0 ? LUAU_POLL_FIRST_DELAY : LUAU_POLL_INTERVAL);
        try {
            await luauLimiter.acquire();
            const res = await axios.get(pollUrl, {
                headers: { 'x-api-key': apiKey },
                timeout: 30000
            });
            const state = res.data?.state;
            if (state === 'COMPLETE' || state === 'FAILED' || state === 'CANCELLED') {
                const logsUrl = `${pollUrl}/logs`;
                try {
                    const logsRes = await axios.get(logsUrl, {
                        headers: { 'x-api-key': apiKey },
                        timeout: 20000
                    });
                    logsText = JSON.stringify(logsRes.data || '');
                } catch (_) {}
                if (state !== 'COMPLETE') {
                    const err = new Error(`Luau execution task ${state}`);
                    err.luauFailed = true;
                    err.cachedIds = [...ctx.cachedIds];
                    throw err;
                }
                break;
            }
        } catch (error) {
            if (error.luauFailed) throw error;
            const status = error.response?.status;
            if (status === 429) luauLimiter.penalize(getRetryAfterMs(error));
        }
    }

    for (let idx = 0; idx < pending.length; idx++) {
        const match = logsText.match(new RegExp(`MESH_ID_${idx}=([^"\\\\\\s]+)`));
        const meshId = match ? match[1].replace(/^rbxassetid:\/\//i, '').replace(/[^\d]/g, '') : '';
        if (meshId) {
            results[pending[idx].imageName] = meshId;
            assetCache.set(`MeshContent|${pending[idx].modelId}`, meshId);
            ctx.openUse.add(meshId);
        }
    }

    recordLatency('Model', Date.now() - startedAt);
    return results;
}

// Grants the experience "Use" on the assets, up to 50 per request. Never throws:
// a failure is only logged, so it cannot break a conversion.
async function grantAssetPermissions(assetIds, interaction) {
    const apiKey = process.env.ROBLOX_API_KEY;
    if (!apiKey || !assetIds.length) return;

    const unique = [...new Set(assetIds.map(String).filter(id => /^\d+$/.test(id) && id !== '0'))];
    const batches = [];
    for (let i = 0; i < unique.length; i += 50) batches.push(unique.slice(i, i + 50));

    await Promise.all(batches.map(async batch => {
        for (let attempt = 0; attempt <= 2; attempt++) {
            try {
                await permissionLimiter.acquire();
                const res = await axios.patch(
                    `${ROBLOX_API_BASE}/asset-permissions-api/v1/assets/permissions`,
                    {
                        subjectType: 'Universe',
                        subjectId: String(UNIVERSE_ID),
                        action: 'Use',
                        requests: batch.map(id => ({ assetId: Number(id), grantToDependencies: true }))
                    },
                    {
                        headers: {
                            'x-api-key': apiKey,
                            'Content-Type': 'application/json'
                        },
                        timeout: 15000
                    }
                );
                if (res?.data?.errors?.length) {
                    console.warn('[PERMISSIONS] Not shared:', JSON.stringify(res.data.errors).slice(0, 500));
                }
                return;
            } catch (error) {
                const status = error.response?.status;
                if (status === 429) permissionLimiter.penalize(getRetryAfterMs(error));
                const retryable = !status || status === 429 || status >= 500;
                if (!retryable || attempt === 2) {
                    console.warn(
                        `[PERMISSIONS] Request failed (${status || error.message}):`,
                        JSON.stringify(error.response?.data || '').slice(0, 300)
                    );
                    return;
                }
                await sleep(1000);
            }
        }
    }));
}

function normalizeZipPath(entryPath) {
    return String(entryPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function sanitizeFileName(name) {
    return String(name || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
}

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function runWithConcurrency(items, limit, worker) {
    const queue = [...items];
    const runners = Array.from({ length: Math.min(limit, queue.length) }, async () => {
        while (queue.length) {
            const item = queue.shift();
            await worker(item);
        }
    });
    await Promise.all(runners);
}

async function updateProgress(interaction, percent, status) {
    if (typeof interaction?.progress === 'function') {
        await interaction.progress(percent, status);
    }
}

function detectCrosshairCrop(width, height) {
    const size = Math.max(1, Math.min(width, height));
    return { left: 0, top: 0, width: size, height: size };
}

// Accepts a HEX string or the { hex, mode, items } object sent by server.js.
function normalizeRecolorConfig(recolor) {
    if (!recolor) return null;
    const isObject = typeof recolor === 'object';
    const clean = String((isObject ? recolor.hex : recolor) || '').replace(/^#/, '').trim();
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
    const items = isObject && Array.isArray(recolor.items) ? new Set(recolor.items) : null;
    return { hex: clean.toLowerCase(), items };
}

async function applyRecolorToPngFile(filePath, cfg) {
    const hex = cfg.hex;
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const buf = await sharp(filePath)
        .ensureAlpha()
        .tint({ r, g, b })
        .png()
        .toBuffer();
    await fs.promises.writeFile(filePath, buf);
}

async function findInvalidSquareTextures(candidates) {
    const invalid = [];
    for (const c of candidates) {
        try {
            const meta = await sharp(c.imagePath).metadata();
            if (!meta.width || !meta.height || meta.width !== meta.height || !VALID_SIZES.includes(meta.width)) {
                invalid.push({ ...c, targetSize: 16 });
            }
        } catch (_) {
            invalid.push({ ...c, targetSize: 16 });
        }
    }
    return invalid;
}

async function confirmCropInvalidTextures(interaction) {
    if (typeof interaction?.confirmCrop === 'function') {
        return Boolean(await interaction.confirmCrop());
    }
    return true;
}

async function cropTextureToSquare(filePath, targetSize) {
    const buf = await sharp(filePath)
        .ensureAlpha()
        .resize(targetSize, targetSize, { fit: 'cover', kernel: sharp.kernel.nearest })
        .png()
        .toBuffer();
    await fs.promises.writeFile(filePath, buf);
}

function decompressBridgeDuelsZbase64(payload) {
    const parsed = typeof payload === 'string' ? JSON.parse(payload) : payload;
    if (!parsed || parsed.t !== 'buffer' || typeof parsed.zbase64 !== 'string') {
        throw new Error('Invalid BridgeDuels buffer payload.');
    }
    const raw = Buffer.from(parsed.zbase64.replace(/\s+/g, ''), 'base64');
    return zstdDecompressSync(raw).toString('utf8');
}

// Entry point used by server.js: adapts its arguments to processPackFromDownload.
async function portPack(
    sourceZipBuffer,
    displayName,
    onProgress,
    recolorConfig = null,
    onLog = null,
    selectSky = null,
    options = {}
) {
    const interaction = {
        progress: (percent, status) => onProgress?.({ percent, status }),
        log: onLog,
        selectSky,
        onPreviews: options.onPreviews,
        woolToClay: Boolean(options.woolToClay || options.overlayWoolToClay),
        changeSwords: Boolean(options.changeSwords)
    };

    return processPackFromDownload(
        interaction,
        sourceZipBuffer,
        displayName,
        AUTO_SELECTED_RESOURCES,
        recolorConfig,
        options.overlayType || null
    );
}

module.exports = {
    portPack,
    AUTO_SELECTED_RESOURCES,
    VALID_SIZES,
    FINAL_SIZE,
    processPackFromDownload,
    uploadStudioAssetBuffer,
    decompressBridgeDuelsZbase64
};
