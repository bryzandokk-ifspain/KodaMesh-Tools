const sharp = require('sharp');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');
const unzipper = require('unzipper');
const zlib = require('node:zlib');

const { generatePixelMeshGlb } = require('./systems/mesh-generator');
const { runSkyOverlayOnly, runBlocksOverlayOnly } = require('./overlay-engine');

const zstdCompressSync = zlib.zstdCompressSync;
const zstdDecompressSync = zlib.zstdDecompressSync;

// ============================================================
// CONFIG (TURBO < 30s)
// ============================================================

const VALID_SIZES = [16, 32, 64, 128, 256, 512];
const FINAL_SIZE = 1024;
const CONCURRENCY = 6;
const MAX_RETRIES = 2;
const RETRY_BASE_DELAY = 250;

const ASSET_POLL_INTERVAL = 500;
const ASSET_POLL_ATTEMPTS = 80;

const LUAU_POLL_INTERVAL = 500;
const LUAU_POLL_ATTEMPTS = 90;

const OPERATION_INQUIRY_MIN_INTERVAL = 250;
let operationInquiryQueue = Promise.resolve();
let nextOperationInquiryAt = 0;

function scheduleOperationInquiry() {
    const scheduled = operationInquiryQueue.then(async () => {
        const wait = Math.max(0, nextOperationInquiryAt - Date.now());
        if (wait > 0) await sleep(wait);
        nextOperationInquiryAt = Date.now() + OPERATION_INQUIRY_MIN_INTERVAL;
    });
    operationInquiryQueue = scheduled.catch(() => {});
    return scheduled;
}

function getRetryAfterMs(error) {
    const value = error?.response?.headers?.['retry-after'];
    if (value == null) return 0;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, Math.min(4000, seconds * 1000));
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, Math.min(4000, date - Date.now())) : 0;
}

const UNIVERSE_ID = '10764746325';
const PLACE_ID = '113531224892646';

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

async function processPackFromDownload(
    interaction,
    sourceZipBuffer,
    displayName,
    selectedResources,
    recolorHex = null,
    overlayType = null
) {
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

    const modeOverlay = String(overlayType || '').trim().toLowerCase();
    if (modeOverlay === 'sky' || modeOverlay === 'blocks') {
        await updateProgress(interaction, 15, `Running ${modeOverlay} overlay only...`);
        if (typeof interaction?.log === 'function') {
            interaction.log(`> Overlay mode selected: ${modeOverlay} (ignoring other pack files)`);
        }

        const uploadPngBuffer = async (pngBuffer, assetDisplayName) => {
            const tmpPath = path.join(
                process.env.TMPDIR || '/tmp',
                `overlay_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.png`
            );
            fs.writeFileSync(tmpPath, pngBuffer);
            try {
                return await uploadAsset(tmpPath, 'Image', assetDisplayName);
            } finally {
                try {
                    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
                } catch (_) {}
            }
        };

        const overlayJson = modeOverlay === 'sky'
            ? await runSkyOverlayOnly(normalizedZipBuffer, {
                onLog: msg => {
                    if (typeof interaction?.log === 'function') interaction.log(msg);
                },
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
                onLog: msg => {
                    if (typeof interaction?.log === 'function') interaction.log(msg);
                },
                uploadPngBuffer
            });

        await updateProgress(interaction, 100, 'Overlay completed');
        if (typeof interaction?.log === 'function') {
            interaction.log('> KodaMesh finished successfully');
        }

        return {
            overlayJson,
            compressedJson: overlayJson,
            mainJson: overlayJson
        };
    }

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
        await updateProgress(interaction, 6, 'Analyzing Resource Pack...');

        const directory = await unzipper.Open.buffer(normalizedZipBuffer);
        if (typeof interaction?.log === 'function') interaction.log('> KodaMesh opened the archive');

        const filesByName = new Map();
        for (const file of directory.files) {
            if (!file || !file.path) continue;
            const normalized = normalizeZipPath(file.path);
            if (normalized.endsWith('/')) continue;
            filesByName.set(normalized.toLowerCase(), file);
        }

        const foundFiles = {};
        const missingImages = [];
        for (const imageName of selectedItemImages) {
            const wantedPath = `${ITEMS_PATH}/${imageName}`.toLowerCase();
            const file = filesByName.get(wantedPath);
            if (!file) missingImages.push(imageName);
            else foundFiles[imageName] = file;
        }

        if (missingImages.length > 0) {
            const missingList = missingImages.join(', ');
            if (typeof interaction?.log === 'function') interaction.log(`! Missing required objects: ${missingList}`);
            throw new Error(`Missing required objects: ${missingList}`);
        }

        const availableItemImages = selectedItemImages.filter(imageName => Boolean(foundFiles[imageName]));

        const foundWoolFiles = {};
        for (const woolName of selectedWoolImages) {
            const file = filesByName.get(`${WOOL_PATH}/${woolName}`.toLowerCase());
            if (file) foundWoolFiles[woolName] = file;
        }
        const foundWoolNames = Object.keys(foundWoolFiles);

        const foundSkyFiles = {};
        if (skySelected) {
            for (const skyName of SKY_SOURCES) {
                const file = filesByName.get(`${SKY_PATH}/${skyName}`.toLowerCase());
                if (file) foundSkyFiles[skyName] = file;
            }
        }
        const foundSkyNames = Object.keys(foundSkyFiles);

        const crosshairFile = crosshairSelected ? filesByName.get(GUI_ICONS_PATH.toLowerCase()) : null;

        const imagesDir = path.join(tempDir, 'images');
        fs.mkdirSync(imagesDir, { recursive: true });

        // Extraer items, lanas y buffers en paralelo
        await updateProgress(interaction, 12, 'Extracting textures in parallel...');
        const recolorCfg = recolorHex ? normalizeRecolorConfig(recolorHex) : null;

        await Promise.all([
            ...availableItemImages.map(async imageName => {
                const buffer = await foundFiles[imageName].buffer();
                const outPath = path.join(imagesDir, imageName);
                fs.writeFileSync(outPath, buffer);
                if (recolorCfg && (!recolorCfg.items || recolorCfg.items.has(imageName))) {
                    await applyRecolorToPngFile(outPath, recolorCfg);
                }
            }),
            ...foundWoolNames.map(async woolName => {
                const buffer = await foundWoolFiles[woolName].buffer();
                fs.writeFileSync(path.join(tempDir, `wool_${sanitizeFileName(woolName)}`), buffer);
            })
        ]);

        // Validar y recortar cuadradas en paralelo
        const squareTextureCandidates = [
            ...availableItemImages.map(imageName => ({
                imageName,
                imagePath: path.join(imagesDir, imageName),
                type: 'item'
            })),
            ...foundWoolNames.map(woolName => ({
                imageName: woolName,
                imagePath: path.join(tempDir, `wool_${sanitizeFileName(woolName)}`),
                type: 'wool'
            }))
        ];

        const invalidSquareTextures = await findInvalidSquareTextures(squareTextureCandidates);
        if (invalidSquareTextures.length > 0) {
            await Promise.all(
                invalidSquareTextures.map(texture => cropTextureToSquare(texture.imagePath, texture.targetSize))
            );
        }

        const generatedAssets = {};
        const meshRequired = availableItemImages.filter(imageName => IMAGE_MAPPINGS[imageName]?.mesh?.length > 0);

        // Ejecutar items, lanas y crosshair en paralelo con alta concurrencia
        await updateProgress(interaction, 18, 'Uploading textures & generating meshes...');

        const woolTask = foundWoolNames.length > 0
            ? runWithConcurrency(foundWoolNames, CONCURRENCY, async woolName => {
                const inputPath = path.join(tempDir, `wool_${sanitizeFileName(woolName)}`);
                const outputPath = path.join(tempDir, `wool_texture_${sanitizeFileName(woolName)}`);
                await createTexture(inputPath, outputPath);
                const field = WOOL_MAPPINGS[woolName];
                const textureId = await uploadAsset(outputPath, 'Image', `PortPack_${field}_${Date.now()}`);
                woolAssets[woolName] = { field, textureId: String(textureId) };
            })
            : Promise.resolve();

        const woolAssets = {};

        const crosshairTask = (async () => {
            if (!crosshairSelected || !crosshairFile) return null;
            const iconsBuffer = await crosshairFile.buffer();
            const iconsPath = path.join(tempDir, 'icons.png');
            const crosshairPath = path.join(tempDir, 'crosshair.png');
            fs.writeFileSync(iconsPath, iconsBuffer);
            const iconsMetadata = await sharp(iconsPath).metadata();
            if (!iconsMetadata.width || !iconsMetadata.height) return null;
            const crosshairCrop = detectCrosshairCrop(iconsMetadata.width, iconsMetadata.height);
            await sharp(iconsPath)
                .extract(crosshairCrop)
                .resize(FINAL_SIZE, FINAL_SIZE, { kernel: sharp.kernel.nearest })
                .png({ compressionLevel: 6 })
                .toFile(crosshairPath);
            return String(await uploadAsset(crosshairPath, 'Image', `PortPack_Crosshair_${Date.now()}`));
        })();

        let completed = 0;
        const itemsTask = availableItemImages.length > 0
            ? runWithConcurrency(availableItemImages, CONCURRENCY, async imageName => {
                const imagePath = path.join(imagesDir, imageName);
                const baseName = path.basename(imageName, '.png');
                const texturePath = path.join(tempDir, `texture_${sanitizeFileName(imageName)}`);
                const mapping = IMAGE_MAPPINGS[imageName];
                const needsMesh = mapping?.mesh?.length > 0;

                const [metadata] = await Promise.all([
                    sharp(imagePath).metadata(),
                    createTexture(imagePath, texturePath)
                ]);

                const width = metadata.width;
                const height = metadata.height;

                if (!width || !height) throw new Error(`Could not detect the resolution of ${imageName}.`);
                if (width !== height) throw new Error(`${imageName} is not square (${width}x${height}).`);
                if (!VALID_SIZES.includes(width)) {
                    throw new Error(
                        `${imageName} has resolution ${width}x${height}.\nAllowed: ${VALID_SIZES.map(x => `${x}x${x}`).join(', ')}`
                    );
                }

                let glbPath = null;
                const meshPromise = needsMesh
                    ? (glbPath = path.join(tempDir, `${baseName}.glb`), generatePixelMeshGlb({
                        imagePath,
                        outputPath: glbPath,
                        originalSize: width,
                        rotationX: ROTATION_X,
                        rotationY: ROTATION_Y,
                        rotationZ: ROTATION_Z,
                        thickness: 0.10
                    }))
                    : Promise.resolve();

                const textureUploadPromise = uploadAsset(
                    texturePath,
                    'Image',
                    `PortPack_${baseName}_Texture_${Date.now()}`
                );

                const [textureId] = await Promise.all([textureUploadPromise, meshPromise]);
                let modelId = null;

                if (needsMesh) {
                    modelId = await uploadAsset(
                        glbPath,
                        'Model',
                        `PortPack_${baseName}_Mesh_${Date.now()}`
                    );
                }

                generatedAssets[imageName] = {
                    textureId: String(textureId),
                    modelId: modelId ? String(modelId) : null
                };

                completed++;
                const pct = Math.min(82, 18 + Math.round((completed / availableItemImages.length) * 64));
                await updateProgress(interaction, pct, `Processed ${completed}/${availableItemImages.length}`);
            })
            : Promise.resolve();

        const [, crosshairTextureId] = await Promise.all([
            Promise.all([itemsTask, woolTask]),
            crosshairTask
        ]);

        // Sky selection & upload
        const skyAssets = {};
        let selectedSkyName = null;
        if (skySelected && foundSkyNames.length > 0) {
            selectedSkyName = typeof interaction?.selectSky === 'function'
                ? await interaction.selectSky(foundSkyNames, foundSkyFiles)
                : foundSkyNames[0];

            if (!selectedSkyName || !foundSkyFiles[selectedSkyName]) {
                throw new Error('No valid sky was selected.');
            }

            const skyBuffer = await foundSkyFiles[selectedSkyName].buffer();
            const skySourcePath = path.join(tempDir, `sky_source_${sanitizeFileName(selectedSkyName)}`);
            fs.writeFileSync(skySourcePath, skyBuffer);

            const skyRecolorCfg = normalizeRecolorConfig(recolorHex);
            if (skyRecolorCfg && (!skyRecolorCfg.items || skyRecolorCfg.items.has('sky'))) {
                await applyRecolorToPngFile(skySourcePath, skyRecolorCfg);
            }

            const skyMetadata = await sharp(skySourcePath).metadata();
            if (!skyMetadata.width || !skyMetadata.height || skyMetadata.width % 3 !== 0 || skyMetadata.height % 2 !== 0) {
                throw new Error(`Invalid 3x2 sky resolution in ${selectedSkyName}.`);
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

            await Promise.all(
                skyFaces.map(async face => {
                    const facePath = path.join(tempDir, `sky_${face.name}.png`);
                    const field = SKY_MAPPINGS[face.name];

                    await sharp(skySourcePath)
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
                        .png({ compressionLevel: 6, force: true })
                        .toFile(facePath);

                    const textureId = await uploadAsset(facePath, 'Image', `PortPack_${field}_${Date.now()}`);
                    skyAssets[field] = String(textureId);
                })
            );
        }

        const modelEntries = meshRequired
            .filter(imageName => generatedAssets[imageName]?.modelId)
            .map(imageName => ({
                imageName,
                modelId: generatedAssets[imageName].modelId
            }));

        if (modelEntries.length > 0) {
            await updateProgress(interaction, 92, 'Extracting MeshIDs...');
            const meshIds = await extractAllMeshIdsWithLuau(modelEntries);
            for (const entry of modelEntries) {
                const meshId = meshIds[entry.imageName];
                if (!meshId) throw new Error(`Luau did not return MeshId for ${entry.imageName}.`);
                generatedAssets[entry.imageName].meshId = String(meshId);
            }
        }

        await updateProgress(interaction, 97, 'Compressing main JSON...');
        const finalPack = embedSkyIntoPack(
            buildFinalPack(generatedAssets, woolAssets, selectedResources),
            skyAssets
        );
        const jsonString = JSON.stringify(finalPack, null, 4);
        const jsonBuffer = Buffer.from(jsonString, 'utf8');

        const compressedBuffer = zstdCompressSync(jsonBuffer, {
            params: {
                [zlib.constants.ZSTD_c_compressionLevel]: 6,
                [zlib.constants.ZSTD_c_contentSizeFlag]: 1
            }
        });

        const verifiedJsonBuffer = zstdDecompressSync(compressedBuffer);
        if (!verifiedJsonBuffer.equals(jsonBuffer)) {
            throw new Error('Zstandard verification failed.');
        }

        const compressedJson = JSON.stringify({
            m: null,
            t: 'buffer',
            zbase64: compressedBuffer.toString('base64')
        });

        await updateProgress(interaction, 100, 'PortPack completed');
        if (typeof interaction?.log === 'function') {
            interaction.log('> KodaMesh finished successfully!');
        }

        return {
            compressedJson,
            selectedSkyName,
            crosshairTextureId,
            itemCount: availableItemImages.length,
            woolCount: foundWoolNames.length,
            meshCount: modelEntries.length
        };
    } catch (error) {
        console.error('[ERROR] /portpack:', error);
        throw error;
    } finally {
        try {
            if (fs.existsSync(tempDir)) {
                fs.rmSync(tempDir, { recursive: true, force: true });
            }
        } catch (_) {}
    }
}

// ============================================================
// HELPERS
// ============================================================

function detectCrosshairCrop(width, height) {
    if (width >= 16 && height >= 16) {
        const scale = width / 2
