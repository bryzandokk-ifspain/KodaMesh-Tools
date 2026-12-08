const sharp = require('sharp');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');
const unzipper = require('unzipper');

const zlib = require('node:zlib');

const { generatePixelMeshGlb } = require('./systems/mesh-generator');
const zstdCompressSync = zlib.zstdCompressSync;
const zstdDecompressSync = zlib.zstdDecompressSync;


// ============================================================
// CONFIG
// ============================================================

const VALID_SIZES = [
    16,
    32,
    64,
    128,
    256,
    512
];

const FINAL_SIZE = 1024;

const CONCURRENCY = 2;

const MAX_RETRIES = 2;
const RETRY_BASE_DELAY = 800;

const ASSET_POLL_INTERVAL = 1500;
const ASSET_POLL_ATTEMPTS = 180;

const LUAU_POLL_INTERVAL = 1500;
const LUAU_POLL_ATTEMPTS = 240;

// Throttle Roblox operation-status requests across all concurrent uploads.
const OPERATION_INQUIRY_MIN_INTERVAL = 1000;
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
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

const UNIVERSE_ID =
    '10764746325';

const PLACE_ID =
    '113531224892646';


// ============================================================
// MESH ROTATIONS
// ============================================================

const ROTATION_X = 90;
const ROTATION_Y = -45;
const ROTATION_Z = 0;


// ============================================================
// PATHS
// ============================================================

const ITEMS_PATH =
    'assets/minecraft/textures/items';

const WOOL_PATH =
    'assets/minecraft/textures/blocks';

const SKY_PATH =
    'assets/minecraft/mcpatcher/sky/world0';

const GUI_ICONS_PATH =
    'assets/minecraft/textures/gui/icons.png';


// ============================================================
// REQUIRED ITEM IMAGES
// ============================================================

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


// ============================================================
// OPTIONAL WOOL IMAGES
// ============================================================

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


// ============================================================
// WOOL MAPPING
// ============================================================

const WOOL_MAPPINGS = {

    'wool_colored_green.png':
        'ClayGreen',

    'wool_colored_blue.png':
        'ClayBlue',

    'wool_colored_orange.png':
        'ClayOrange',

    'wool_colored_gray.png':
        'ClayGrey',

    'wool_colored_cyan.png':
        'ClayCyan',

    'wool_colored_yellow.png':
        'ClayYellow',

    'wool_colored_purple.png':
        'ClayPurple',

    'wool_colored_red.png':
        'ClayRed'

};


// ============================================================
// SKY SOURCES
// ============================================================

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


// ============================================================
// SKY MAPPING
// ============================================================

const SKY_MAPPINGS = {

    bottom: 'SkyBottom',
    top: 'SkyTop',
    left: 'SkyLeft',
    back: 'SkyBack',
    right: 'SkyRight',
    front: 'SkyFront'

};


// ============================================================
// ITEM MAPPING
// ============================================================

const IMAGE_MAPPINGS = {

    'bow_standby.png': {
        mesh: ['Bow0Mesh'],
        texture: ['Bow0Texture']
    },

    'bow_pulling_0.png': {
        mesh: ['Bow1Mesh'],
        texture: ['Bow1Texture']
    },

    'bow_pulling_1.png': {
        mesh: ['Bow2Mesh'],
        texture: ['Bow2Texture']
    },

    'bow_pulling_2.png': {
        mesh: ['Bow3Mesh'],
        texture: ['Bow3Texture']
    },

    'diamond.png': {
        mesh: ['DiamondMesh'],
        texture: [
            'DiamondTexture',
            'DiamondVPImage'
        ]
    },

    'diamond_sword.png': {
        mesh: ['SwordMesh'],
        texture: [
            'DiamondSwordTexture',
            'DiamondSwordVPImage'
        ]
    },

    'emerald.png': {
        mesh: ['EmeraldMesh'],
        texture: [
            'EmeraldTexture',
            'EmeraldVPImage'
        ]
    },

    'ender_pearl.png': {
        mesh: ['PearlMesh'],
        texture: [
            'PearlTexture',
            'PearlVPImage'
        ]
    },

    'gold_sword.png': {
        mesh: [],
        texture: [
            'GoldSwordTexture',
            'GoldSwordVPImage'
        ]
    },

    'iron_sword.png': {
        mesh: [],
        texture: [
            'SwordTexture',
            'SwordVPImage'
        ]
    },

    'wood_sword.png': {
        mesh: [],
        texture: [
            'WoodenSwordTexture',
            'WoodenSwordVPImage'
        ]
    },

    'diamond_pickaxe.png': {
        mesh: ['PickaxeMesh'],
        texture: [
            'DiamondPickaxeTexture',
            'DiamondPickaxeVPImage'
        ]
    },

    'gold_pickaxe.png': {
        mesh: [],
        texture: [
            'GoldPickaxeTexture',
            'GoldPickaxeVPImage'
        ]
    },

    'iron_pickaxe.png': {
        mesh: [],
        texture: [
            'PickaxeTexture',
            'PickaxeVPImage'
        ]
    },

    'wood_pickaxe.png': {
        mesh: [],
        texture: [
            'WoodenPickaxeTexture',
            'WoodenPickaxeVPImage'
        ]
    },

    'apple_golden.png': {
        mesh: ['GoldAppleMesh'],
        texture: [
            'GoldAppleTexture',
            'GoldAppleVPImage'
        ]
    },

    'iron_ingot.png': {
        mesh: ['IronMesh'],
        texture: [
            'IronTexture',
            'IronVPImage'
        ]
    },

    'diamond_axe.png': {
        mesh: ['AxeMesh'],
        texture: [
            'DiamondAxeTexture',
            'DiamondAxeVPImage'
        ]
    },

    'gold_axe.png': {
        mesh: [],
        texture: [
            'GoldAxeTexture',
            'GoldAxeVPImage'
        ]
    },

    'iron_axe.png': {
        mesh: [],
        texture: [
            'AxeTexture',
            'AxeVPImage'
        ]
    },

    'wood_axe.png': {
        mesh: [],
        texture: [
            'WoodenAxeTexture',
            'WoodenAxeVPImage'
        ]
    },

    'shears.png': {
        mesh: ['ShearsMesh'],
        texture: [
            'ShearsTexture',
            'ShearsVPImage'
        ]
    },

    'potion_bottle_empty.png': {
        mesh: [
            'SpeedPotionMesh',
            'JumpPotionMesh'
        ],
        texture: [
            'SpeedPotionTexture',
            'SpeedPotionVPImage',
            'JumpPotionTexture',
            'JumpPotionVPImage'
        ]
    },

    'fireball.png': {
        mesh: ['FireballMesh'],
        texture: [
            'FireballTexture',
            'FireballVPImage'
        ]
    }

};


// Every supported resource is processed automatically. No resource selector is shown.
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

    "DefaultBowRotation": [
        3,
        10,
        0
    ],

    "DefaultBowScale": [
        2.25,
        2.25,
        2.25
    ],

    "DefaultBowVPImage": "125562846132623",

    "DiamondMesh": "89942433665877",

    "DiamondPickaxeTexture": "100600191665018",
    "DiamondPickaxeVPImage": "79286119024383",

    "DiamondRotation": [
        0,
        0,
        -35
    ],

    "DiamondScale": [
        1.75,
        1.75,
        1.75
    ],

    "DiamondSwordTexture": "70607247755398",
    "DiamondSwordVPImage": "121813241620253",

    "DiamondTexture": "110971495548600",
    "DiamondVPImage": "80980212931542",

    "EmeraldMesh": "103144736944926",

    "EmeraldRotation": [
        0,
        0,
        -35
    ],

    "EmeraldScale": [
        1.75,
        1.75,
        1.75
    ],

    "EmeraldTexture": "76814700693963",
    "EmeraldVPImage": "114574104351628",

    "GoldAppleEatingScale": [
        2,
        2,
        2
    ],

    "GoldAppleMesh": "102080395642844",

    "GoldAppleRotation": [
        0,
        -90,
        0
    ],

    "GoldAppleScale": [
        2,
        2,
        2
    ],

    "GoldAppleTexture": "134804404631534",
    "GoldAppleVPImage": "87840797652428",

    "GoldPickaxeTexture": "100702988360136",
    "GoldPickaxeVPImage": "93648784178538",

    "GoldSwordTexture": "128274654568144",
    "GoldSwordVPImage": "102241119116435",

    "IronMesh": "140129701237490",

    "IronRotation": [
        0,
        0,
        -35
    ],

    "IronScale": [
        1.5,
        1.5,
        1.5
    ],

    "IronTexture": "92208499998673",
    "IronVPImage": "75536662764889",

    "PearlMesh": "0",
    "PearlTexture": "0",
    "PearlVPImage": "0",

    "PearlRotation": [
        0,
        0,
        -35
    ],

    "PickaxeMesh": "125989025789786",

    "PickaxeRotation": [
        0,
        0,
        0
    ],

    "PickaxeScale": [
        2,
        2,
        2
    ],

    "PickaxeTexture": "133923679754669",
    "PickaxeVPImage": "85938952726145",

    "ReducedBlockLag": true,

    "SwordBlockingRotation": [
        -45,
        110,
        -30
    ],

    "SwordBlockingScale": [
        2,
        2,
        2
    ],

    "SwordMesh": "122647348621426",

    "SwordRotation": [
        0,
        -180,
        0
    ],

    "SwordScale": [
        2,
        2,
        2
    ],

    "SwordTexture": "97652904601266",
    "SwordVPImage": "85738183333201",

    "WoodenPickaxeTexture": "130067289543263",
    "WoodenPickaxeVPImage": "81722050094564",

    "WoodenSwordTexture": "95597552216546",
    "WoodenSwordVPImage": "137681027313560",

    "AxeMesh": "0",

    "AxeRotation": [
        0,
        180,
        0
    ],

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

    "ShearsRotation": [
        0,
        0,
        -35
    ],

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
// ATTACHMENT
// ============================================================

async function processPackFromDownload(
    interaction,
    sourceZipBuffer,
    displayName,
    selectedResources,
    recolorHex = null
) {

    const selectedSet =
        new Set(
            selectedResources || []
        );


    const selectedItemImages =
        REQUIRED_IMAGES.filter(
            imageName =>
                selectedSet.has(
                    `item:${imageName}`
                )
        );


    const selectedWoolImages =
        WOOL_IMAGES.filter(
            woolName =>
                selectedSet.has(
                    `wool:${woolName}`
                )
        );


    const skySelected =
        selectedSet.has(
            'sky'
        );


    const crosshairSelected =
        selectedSet.has(
            'crosshair'
        );


    console.log(
        '[PORTPACK] Automatic resources:',
        Array.from(
            selectedSet
        )
    );


    const tempRoot =
        path.join(
            __dirname,
            '..',
            'temp'
        );

    fs.mkdirSync(
        tempRoot,
        {
            recursive: true
        }
    );

    const jobId =
        `portpack_${Date.now()}_${Math.random()
            .toString(36)
            .slice(2, 8)}`;

    const tempDir =
        path.join(
            tempRoot,
            jobId
        );

    fs.mkdirSync(
        tempDir,
        {
            recursive: true
        }
    );

    try {

        await updateProgress(interaction, 3, `Preparing ${displayName}...`);
        sourceZipBuffer = Buffer.isBuffer(sourceZipBuffer)
            ? sourceZipBuffer
            : Buffer.from(sourceZipBuffer || []);

        if (!Buffer.isBuffer(sourceZipBuffer) || sourceZipBuffer.length < 4 ||
            sourceZipBuffer[0] !== 0x50 || sourceZipBuffer[1] !== 0x4B) {
            throw new Error('The downloaded attachment is not a valid ZIP file. Check that the Discord attachment is a real .zip file.');
        }



        // ====================================================
        // ZIP
        // ====================================================

        await updateProgress(
            interaction,
            8,
            'Analyzing Resource Pack...'
        );

        const directory =
            await unzipper.Open.buffer(
                sourceZipBuffer
            );

        if (typeof interaction?.log === 'function') interaction.log('> KodaMesh opened the archive');

        const filesByName =
            new Map();

        for (
            const file of directory.files
        ) {

            if (
                !file ||
                !file.path
            ) {
                continue;
            }

            const normalized =
                normalizeZipPath(
                    file.path
                );

            if (
                normalized.endsWith('/')
            ) {
                continue;
            }

            filesByName.set(
                normalized.toLowerCase(),
                file
            );
        }


        // ====================================================
        // SELECTED ITEMS
        // ====================================================

        const foundFiles = {};
        const missingImages = [];

        for (
            const imageName of selectedItemImages
        ) {

            const wantedPath =
                `${ITEMS_PATH}/${imageName}`
                    .toLowerCase();

            const file =
                filesByName.get(
                    wantedPath
                );

            if (!file) {

                missingImages.push(
                    imageName
                );

            } else {

                foundFiles[
                    imageName
                ] = file;
            }
        }


        if (typeof interaction?.log === 'function') interaction.log('> KodaMesh found the available assets');

        if (missingImages.length > 0) {
            const missingList = missingImages.join(', ');
            if (typeof interaction?.log === 'function') interaction.log(`! Missing required objects: ${missingList}`);
            throw new Error(`Missing required objects: ${missingList}`);
        }

        const availableItemImages =
            selectedItemImages.filter(
                imageName =>
                    Boolean(
                        foundFiles[
                            imageName
                        ]
                    )
            );


        // ====================================================
        // WOOL
        // ====================================================

        const foundWoolFiles = {};
        const missingWool = [];

        for (
            const woolName of selectedWoolImages
        ) {

            const wantedPath =
                `${WOOL_PATH}/${woolName}`
                    .toLowerCase();

            const file =
                filesByName.get(
                    wantedPath
                );

            if (file) {

                foundWoolFiles[
                    woolName
                ] = file;

            } else {

                missingWool.push(
                    woolName
                );
            }
        }


        if (
            missingWool.length
        ) {

            console.log(
                '[PORTPACK] Selected wool files missing and skipped:',
                missingWool
            );
            if (typeof interaction?.log === 'function') interaction.log(`! ${missingWool.join(', ')} not found`);
        }


        const foundWoolNames =
            Object.keys(
                foundWoolFiles
            );


        // ====================================================
        // SKY
        // ====================================================

        const foundSkyFiles = {};

        if (
            skySelected
        ) {

            for (
                const skyName of SKY_SOURCES
            ) {

                const wantedPath =
                    `${SKY_PATH}/${skyName}`
                        .toLowerCase();

                const file =
                    filesByName.get(
                        wantedPath
                    );

                if (file) {

                    foundSkyFiles[
                        skyName
                    ] = file;
                }
            }
        }


        const foundSkyNames =
            Object.keys(
                foundSkyFiles
            );


        // ====================================================
        // CROSSHAIR
        // ====================================================

        let crosshairFile =
            null;

        if (
            crosshairSelected
        ) {

            crosshairFile =
                filesByName.get(
                    GUI_ICONS_PATH.toLowerCase()
                );
        }


        console.log(
            `[PORTPACK] Crosshair icons.png: ${
                crosshairFile
                    ? 'FOUND'
                    : crosshairSelected
                        ? 'NOT FOUND - WILL BE OMITTED'
                        : 'NOT SELECTED'
            }`
        );


        // Sky selection is intentionally delayed until the SKY stage,
        // after required item and wool assets have been processed.
        let selectedSkyName = null;


        // ====================================================
        // EXTRACT ITEMS
        // ====================================================

        const imagesDir =
            path.join(
                tempDir,
                'images'
            );

        fs.mkdirSync(
            imagesDir,
            {
                recursive: true
            }
        );


        if (
            availableItemImages.length > 0
        ) {

            await updateProgress(
                interaction,
                10,
                `Extracting ${availableItemImages.length} item textures...`
            );


            await Promise.all(
                availableItemImages.map(
                    async imageName => {

                        const buffer =
                            await foundFiles[
                                imageName
                            ].buffer();

                        fs.writeFileSync(
                            path.join(
                                imagesDir,
                                imageName
                            ),
                            buffer
                        );
                        if (typeof interaction?.log === 'function') interaction.log(`> ${imageName} loaded`);
                    }
                )
            );

        } else {

            await updateProgress(
                interaction,
                10,
                'There are no item textures available to process'
            );
        }


        // Recolor object/item textures only. Wool/block textures are intentionally
        // left untouched so their existing JSON mappings remain exactly as generated.
        if (recolorHex) {
            await updateProgress(
                interaction,
                11,
                `Applying Hue Shift to item textures (#${recolorHex})...`
            );

            const recolorCfg = normalizeRecolorConfig(recolorHex);
            if (recolorCfg) {
                const targetItems = recolorCfg.items
                    ? availableItemImages.filter(imageName => recolorCfg.items.has(imageName))
                    : availableItemImages;

                await Promise.all(
                    targetItems.map(imageName =>
                        applyRecolorToPngFile(
                            path.join(imagesDir, imageName),
                            recolorCfg
                        )
                    )
                );
            }
        }


        // ====================================================
        // PREPARE WOOL FILES FOR RESOLUTION CHECK
        // ====================================================

        for (const woolName of foundWoolNames) {

            const woolFile =
                foundWoolFiles[woolName];

            const woolInputPath =
                path.join(
                    tempDir,
                    `wool_${sanitizeFileName(woolName)}`
                );

            if (!fs.existsSync(woolInputPath)) {

                const buffer =
                    await woolFile.buffer();

                fs.writeFileSync(
                    woolInputPath,
                    buffer
                );
            }
        }


        // ====================================================
        // RESOLUTION CHECK / OPTIONAL CROPPING
        // ====================================================

        const squareTextureCandidates = [];

        for (const imageName of availableItemImages) {

            squareTextureCandidates.push({
                imageName,
                imagePath: path.join(
                    imagesDir,
                    imageName
                ),
                type: 'item'
            });
        }

        for (const woolName of foundWoolNames) {

            squareTextureCandidates.push({
                imageName: woolName,
                imagePath: path.join(
                    tempDir,
                    `wool_${sanitizeFileName(
                        woolName
                    )}`
                ),
                type: 'wool'
            });
        }


        const invalidSquareTextures =
            await findInvalidSquareTextures(
                squareTextureCandidates
            );


        if (invalidSquareTextures.length > 0) {

            if (typeof interaction?.log === 'function') {
                interaction.log(`> KodaMesh is automatically cropping ${invalidSquareTextures.map(texture => texture.imageName).join(', ')}`);
            }

            const shouldCrop =
                await confirmCropInvalidTextures(
                    interaction,
                    invalidSquareTextures
                );

            if (!shouldCrop) {

                throw new Error(
                    'The processing was canceled because there are textures with incompatible resolution.'
                );
            }


            await updateProgress(
                interaction,
                12,
                `Trimming ${invalidSquareTextures.length} texture(s) to their square resolution...`
            );


            await Promise.all(
                invalidSquareTextures.map(
                    texture =>
                        cropTextureToSquare(
                            texture.imagePath,
                            texture.targetSize
                        )
                )
            );

            if (typeof interaction?.log === 'function') interaction.log('> KodaMesh finished automatic PNG cropping');
            console.log(
                '[PORTPACK] Invalid textures cropped:',
                invalidSquareTextures.map(
                    texture =>
                        `${texture.imageName}: ${texture.width}x${texture.height} -> ${texture.targetSize}x${texture.targetSize}`
                )
            );
        }


        // ====================================================
        // PREPARE
        // ====================================================

        const generatedAssets = {};

        const meshRequired =
            availableItemImages.filter(
                imageName =>
                    IMAGE_MAPPINGS[
                        imageName
                    ]?.mesh?.length > 0
            );


        let completed = 0;
        const itemUploadProgress = new Array(availableItemImages.length).fill(0);

        const reportItemUploadProgress = async (index, fraction) => {
            itemUploadProgress[index] = Math.max(
                itemUploadProgress[index],
                Math.max(0, Math.min(1, Number(fraction) || 0))
            );
            const average = itemUploadProgress.reduce((sum, value) => sum + value, 0) /
                Math.max(1, itemUploadProgress.length);
            await updateProgress(
                interaction,
                15 + average * 69,
                'Uploading and processing assets on Roblox'
            );
        };


        await updateProgress(
            interaction,
            15,
            availableItemImages.length > 0
                ? 'Processing textures, Roblox, and mesh geometry in parallel..'
                : 'No items selected available. Continuing..'
        );


        // ====================================================
        // ITEMS
        // ====================================================

        if (
            availableItemImages.length > 0
        ) {

            await runWithConcurrency(
                availableItemImages,
                CONCURRENCY,
                async (imageName, imageIndex) => {

                    const imagePath =
                        path.join(
                            imagesDir,
                            imageName
                        );

                    const baseName =
                        path.basename(
                            imageName,
                            '.png'
                        );

                    const texturePath =
                        path.join(
                            tempDir,
                            `texture_${sanitizeFileName(
                                imageName
                            )}`
                        );

                    const mapping =
                        IMAGE_MAPPINGS[
                            imageName
                        ];

                    const needsMesh =
                        mapping?.mesh?.length > 0;


                    const metadataPromise =
                        sharp(
                            imagePath
                        ).metadata();

                    const texturePromise =
                        createTexture(
                            imagePath,
                            texturePath
                        );

                    const [
                        metadata
                    ] =
                        await Promise.all([
                            metadataPromise,
                            texturePromise
                        ]);


                    const width =
                        metadata.width;

                    const height =
                        metadata.height;


                    if (
                        !width ||
                        !height
                    ) {

                        throw new Error(
                            `Could not detect the resolution of ${imageName}.`
                        );
                    }


                    if (
                        width !== height
                    ) {

                        throw new Error(
                            `${imageName} its not square (${width}x${height}).`
                        );
                    }


                    if (
                        !VALID_SIZES.includes(
                            width
                        )
                    ) {

                        throw new Error(
                            `${imageName} it has resolution ${width}x${height}.\n` +
                            `Allowed: ${VALID_SIZES
                                .map(
                                    x => `${x}x${x}`
                                )
                                .join(', ')}`
                        );
                    }


                    await reportItemUploadProgress(imageIndex, 0.05);

                    const textureUploadPromise =
                        uploadAsset(
                            texturePath,
                            'Image',
                            `PortPack_${baseName}_Texture_${Date.now()}`,
                            fraction => reportItemUploadProgress(
                                imageIndex,
                                needsMesh ? fraction * 0.42 : fraction * 0.94
                            )
                        );


                    let meshPromise = null;

                    let glbPath = null;


                    if (
                        needsMesh
                    ) {

                        glbPath =
                            path.join(
                                tempDir,
                                `${baseName}.glb`
                            );


                        meshPromise =
                            generatePixelMeshGlb({
                                imagePath,
                                outputPath: glbPath,
                                originalSize: width,
                                rotationX: ROTATION_X,
                                rotationY: ROTATION_Y,
                                rotationZ: ROTATION_Z,
                                thickness: 0.10
                            });
                    }


                    const textureId =
                        await textureUploadPromise;


                    let modelId = null;


                    if (
                        needsMesh
                    ) {

                        await meshPromise;
                        await reportItemUploadProgress(imageIndex, 0.52);

                        modelId =
                            await uploadAsset(
                                glbPath,
                                'Model',
                                `PortPack_${baseName}_Mesh_${Date.now()}`,
                                fraction => reportItemUploadProgress(
                                    imageIndex,
                                    0.52 + fraction * 0.46
                                )
                            );
                    }


                    generatedAssets[
                        imageName
                    ] = {

                        textureId:
                            String(
                                textureId
                            ),

                        modelId:
                            modelId
                                ? String(
                                    modelId
                                )
                                : null
                    };


                    completed++;
                    await reportItemUploadProgress(imageIndex, 1);


                    const progress =
                        Math.min(
                            84,
                            15 +
                            Math.round(
                                completed /
                                availableItemImages.length *
                                69
                            )
                        );


                    await updateProgress(
                        interaction,
                        progress,
                        `Processed ${completed}/${availableItemImages.length} • ${imageName}`
                    );
                }
            );

        }


        // ====================================================
        // WOOL
        // ====================================================

        const woolAssets = {};


        if (
            foundWoolNames.length > 0
        ) {

            await updateProgress(
                interaction,
                85,
                `Processing ${foundWoolNames.length} selected Wool..`
            );


            let woolCompleted = 0;


            await runWithConcurrency(
                foundWoolNames,
                CONCURRENCY,
                async woolName => {

                    const woolFile =
                        foundWoolFiles[
                            woolName
                        ];

                    const buffer =
                        await woolFile.buffer();


                    const inputPath =
                        path.join(
                            tempDir,
                            `wool_${sanitizeFileName(
                                woolName
                            )}`
                        );


                    const outputPath =
                        path.join(
                            tempDir,
                            `wool_texture_${sanitizeFileName(
                                woolName
                            )}`
                        );


                    if (!fs.existsSync(inputPath)) {

                        fs.writeFileSync(
                            inputPath,
                            buffer
                        );
                    }


                    await createTexture(
                        inputPath,
                        outputPath
                    );


                    const field =
                        WOOL_MAPPINGS[
                            woolName
                        ];


                    const textureId =
                        await uploadAsset(
                            outputPath,
                            'Image',
                            `PortPack_${field}_${Date.now()}`
                        );


                    woolAssets[
                        woolName
                    ] = {

                        field,

                        textureId:
                            String(
                                textureId
                            )
                    };


                    woolCompleted++;


                    await updateProgress(
                        interaction,
                        85 +
                        Math.round(
                            woolCompleted /
                            foundWoolNames.length *
                            2
                        ),
                        `🧶 Wool ${woolCompleted}/${foundWoolNames.length} • ${woolName}`
                    );
                }
            );
        }


        // ====================================================
        // SKY
        // ====================================================

        const skyAssets = {};

        if (skySelected && foundSkyNames.length > 0) {
            if (typeof interaction?.log === 'function') {
                interaction.log(`> KodaMesh found ${foundSkyNames.length} available sky option(s)`);
            }

            if (typeof interaction?.selectSky === 'function') {
                selectedSkyName = await interaction.selectSky(foundSkyNames, foundSkyFiles);
            } else {
                selectedSkyName = foundSkyNames[0];
            }

            if (!selectedSkyName || !foundSkyFiles[selectedSkyName]) {
                throw new Error('No valid sky was selected.');
            }

            await updateProgress(interaction, 88, `Sky selected: ${selectedSkyName}`);
        } else if (skySelected) {
            if (typeof interaction?.log === 'function') {
                interaction.log('! No compatible sky images were found. Sky will keep default IDs.');
            }
        }

        if (
            selectedSkyName
        ) {

            await updateProgress(
                interaction,
                88,
                `Processing Sky • ${selectedSkyName}...`
            );


            const skyBuffer =
                await foundSkyFiles[
                    selectedSkyName
                ].buffer();


            const skySourcePath =
                path.join(
                    tempDir,
                    `sky_source_${sanitizeFileName(
                        selectedSkyName
                    )}`
                );


            fs.writeFileSync(
                skySourcePath,
                skyBuffer
            );

            const skyRecolorCfg = normalizeRecolorConfig(recolorHex);
            const shouldRecolorSky = Boolean(skyRecolorCfg) && (!skyRecolorCfg.items || skyRecolorCfg.items.has('sky'));
            if (shouldRecolorSky) {
                await applyRecolorToPngFile(
                    skySourcePath,
                    skyRecolorCfg
                );
            }


            const skyMetadata =
                await sharp(
                    skySourcePath
                ).metadata();


            if (
                !skyMetadata.width ||
                !skyMetadata.height
            ) {

                throw new Error(
                    `Could not detect the sky resolution ${selectedSkyName}.`
                );
            }


            if (
                skyMetadata.width % 3 !== 0 ||
                skyMetadata.height % 2 !== 0
            ) {

                throw new Error(
                    `The sky ${selectedSkyName} it doesnt have a valid 3x2 layout\n` +
                    `Resolution found: ${skyMetadata.width}x${skyMetadata.height}`
                );
            }


            const faceWidth =
                Math.floor(
                    skyMetadata.width / 3
                );


            const faceHeight =
                Math.floor(
                    skyMetadata.height / 2
                );


            const skyFaces = [

                {
                    skyNumber: 1,
                    name: 'bottom',
                    left: 0,
                    top: 0
                },

                {
                    skyNumber: 2,
                    name: 'top',
                    left: 1,
                    top: 0
                },

                {
                    skyNumber: 3,
                    name: 'left',
                    left: 2,
                    top: 0
                },

                {
                    skyNumber: 4,
                    name: 'back',
                    left: 0,
                    top: 1
                },

                {
                    skyNumber: 5,
                    name: 'right',
                    left: 1,
                    top: 1
                },

                {
                    skyNumber: 6,
                    name: 'front',
                    left: 2,
                    top: 1
                }

            ];


            let skyCompleted = 0;


            await Promise.all(
                skyFaces.map(
                    async face => {

                        const facePath =
                            path.join(
                                tempDir,
                                `sky_${face.name}.png`
                            );


                        const field =
                            SKY_MAPPINGS[
                                face.name
                            ];


                        await sharp(
                            skySourcePath
                        )
                            .extract({
                                left:
                                    face.left *
                                    faceWidth,

                                top:
                                    face.top *
                                    faceHeight,

                                width:
                                    faceWidth,

                                height:
                                    faceHeight
                            })
                            .resize(
                                FINAL_SIZE,
                                FINAL_SIZE,
                                {
                                    fit:
                                        'fill',

                                    kernel:
                                        sharp.kernel.lanczos3,

                                    withoutEnlargement:
                                        false
                                }
                            )
                            .png({
                                compressionLevel:
                                    9,

                                adaptiveFiltering:
                                    true,

                                force:
                                    true
                            })
                            .toFile(
                                facePath
                            );


                        const textureId =
                            await uploadAsset(
                                facePath,
                                'Image',
                                `PortPack_${field}_${Date.now()}`
                            );


                        skyAssets[
                            field
                        ] =
                            String(
                                textureId
                            );


                        skyCompleted++;


                        await updateProgress(
                            interaction,
                            88 +
                            Math.round(
                                skyCompleted /
                                skyFaces.length *
                                5
                            ),
                            `Sky ${skyCompleted}/6 • ${field}`
                        );
                    }
                )
            );
        }


        // ====================================================
        // CROSSHAIR
        // ====================================================

        let crosshairTextureId = null;


        if (
            crosshairSelected &&
            crosshairFile
        ) {

            await updateProgress(
                interaction,
                93,
                'Detecting Crosshair in gui/icons.png...'
            );


            const iconsBuffer =
                await crosshairFile.buffer();


            const iconsPath =
                path.join(
                    tempDir,
                    'icons.png'
                );


            const crosshairPath =
                path.join(
                    tempDir,
                    'crosshair.png'
                );


            fs.writeFileSync(
                iconsPath,
                iconsBuffer
            );


            const iconsMetadata =
                await sharp(
                    iconsPath
                ).metadata();


            if (
                !iconsMetadata.width ||
                !iconsMetadata.height
            ) {

                throw new Error(
                    'Could not read the resolution of gui/icons.png.'
                );
            }


            const crosshairCrop =
                detectCrosshairCrop(
                    iconsMetadata.width,
                    iconsMetadata.height
                );


            console.log(
                '[CROSSHAIR] icons.png:',
                `${iconsMetadata.width}x${iconsMetadata.height}`
            );


            console.log(
                '[CROSSHAIR] Crop:',
                crosshairCrop
            );


            await sharp(
                iconsPath
            )
                .extract(
                    crosshairCrop
                )
                .resize(
                    FINAL_SIZE,
                    FINAL_SIZE,
                    {
                        kernel:
                            sharp.kernel.nearest
                    }
                )
                .png()
                .toFile(
                    crosshairPath
                );


            crosshairTextureId =
                await uploadAsset(
                    crosshairPath,
                    'Image',
                    `PortPack_Crosshair_${Date.now()}`
                );


            crosshairTextureId =
                String(
                    crosshairTextureId
                );


            console.log(
                `[CROSSHAIR] TextureId: ${crosshairTextureId}`
            );

        } else if (
            crosshairSelected
        ) {

            await updateProgress(
                interaction,
                93,
                'Selected crosshair but gui/icons.png does not exist. Continuing..'
            );
        }


        // ====================================================
        // VALIDATE
        // ====================================================

        if (
            Object.keys(
                generatedAssets
            ).length !==
            availableItemImages.length
        ) {

            throw new Error(
                `Only processed ${Object.keys(
                    generatedAssets
                ).length}/${availableItemImages.length} selected textures available`
            );
        }


        // ====================================================
        // LUAU
        // ====================================================

        const modelEntries =
            meshRequired
                .filter(
                    imageName =>
                        generatedAssets[
                            imageName
                        ]?.modelId
                )
                .map(
                    imageName => ({
                        imageName,

                        modelId:
                            generatedAssets[
                                imageName
                            ].modelId
                    })
                );


        let meshIds = {};


        if (
            modelEntries.length > 0
        ) {

            await updateProgress(
                interaction,
                94,
                `Extracting ${modelEntries.length} MeshID in a single Roblox task`
            );


            meshIds =
                await extractAllMeshIdsWithLuau(
                    modelEntries
                );


            for (
                const entry of modelEntries
            ) {

                const meshId =
                    meshIds[
                        entry.imageName
                    ];


                if (!meshId) {

                    throw new Error(
                        `Luau didnt return MeshId for ${entry.imageName}.`
                    );
                }


                generatedAssets[
                    entry.imageName
                ].meshId =
                    String(
                        meshId
                    );
            }

        } else {

            await updateProgress(
                interaction,
                94,
                'There are no selected Meshes that need Luau extraction'
            );
        }


        // ====================================================
        // MAIN JSON (CON SKY INCRUSTADO)
        // ====================================================

        if (typeof interaction?.log === 'function') interaction.log('> KodaMesh converted the available assets');
        if (typeof interaction?.log === 'function') interaction.log('> Extracting MeshIDs');
        await updateProgress(
            interaction,
            96,
            'Building Bridge Duels JSON'
        );


        const finalPack =
            embedSkyIntoPack(
                buildFinalPack(
                    generatedAssets,
                    woolAssets,
                    selectedResources
                ),
                skyAssets
            );


        const jsonString =
            JSON.stringify(
                finalPack,
                null,
                4
            );


        // ====================================================
        // MAIN ZSTD + BASE64
        // ====================================================

        await updateProgress(
            interaction,
            98,
            'Compressing main JSON'
        );


        const jsonBuffer = Buffer.from(
            jsonString,
            'utf8'
        );

        // zstdCompress() uses a streaming frame and may omit the frame
        // content-size field. Bridge Duels expects that size to be present.
        // zstdCompressSync() creates a single-pass frame with a known size.
        if (typeof interaction?.log === 'function') interaction.log('> KodaMesh is compressing the Main JSON');
        const compressedBuffer = zstdCompressSync(
            jsonBuffer,
            {
                params: {
                    [zlib.constants.ZSTD_c_compressionLevel]: 10,
                    [zlib.constants.ZSTD_c_contentSizeFlag]: 1
                }
            }
        );

        // Validate the Zstandard frame before wrapping it for Bridge Duels.
        const zstdMagic = compressedBuffer.subarray(0, 4).toString('hex');
        if (zstdMagic !== '28b52ffd') {
            throw new Error('Generated data does not have a valid Zstandard frame header.');
        }

        const verifiedJsonBuffer = zstdDecompressSync(compressedBuffer);
        if (!verifiedJsonBuffer.equals(jsonBuffer)) {
            throw new Error('Zstandard verification failed: decompressed JSON does not match the original.');
        }

        console.log(
            `[PORTPACK ZSTD] Valid frame • ${compressedBuffer.length} bytes • content size ${jsonBuffer.length} bytes`
        );

        const zbase64 = compressedBuffer.toString('base64');


        const compressedJson =
            JSON.stringify({
                m: null,
                t: 'buffer',
                zbase64
            });


        // ====================================================
        // DONE
        // ====================================================

        if (typeof interaction?.log === 'function' && Object.keys(skyAssets).length === 6) {
            interaction.log('> KodaMesh embedded the Sky IDs into the Main JSON');
        }
        await updateProgress(
            interaction,
            99,
            recolorHex ? `Finalizing recolored pack #${recolorHex}` : 'Finalizing PortPack results'
        );


        console.log('[PORTPACK] Completed successfully');
        return {
            compressedJson,
            selectedSkyName,
            crosshairTextureId,
            itemCount: availableItemImages.length,
            woolCount: foundWoolNames.length,
            meshCount: modelEntries.length
        };


    } catch (error) {

        console.error(
            '[ERROR] /portpack:',
            error
        );


        throw error;

    } finally {

        try {

            if (
                fs.existsSync(
                    tempDir
                )
            ) {

                fs.rmSync(
                    tempDir,
                    {
                        recursive: true,
                        force: true
                    }
                );
            }

        } catch (error) {

            console.warn(
                '[CLEANUP] Error:',
                error.message
            );
        }
    }
}


// ============================================================
// CROSSHAIR DETECTION
// ============================================================

function detectCrosshairCrop(
    width,
    height
) {

    if (
        width >= 16 &&
        height >= 16
    ) {

        const scale =
            width / 256;

        const cellSize =
            Math.max(
                1,
                Math.round(
                    16 * scale
                )
            );

        return {

            left: 0,
            top: 0,

            width:
                Math.min(
                    cellSize,
                    width
                ),

            height:
                Math.min(
                    cellSize,
                    height
                )
        };
    }


    return {

        left: 0,
        top: 0,

        width,
        height
    };
}


// ============================================================
// SKY SELECTOR
// ============================================================

async function selectSky(_context, skyNames) {
    if (!Array.isArray(skyNames) || skyNames.length === 0) return null;
    if (skyNames.length === 1) return skyNames[0];

    const preferred = [
        'skybox.png', 'skybox1.png', 'skybox2.png', 'skybox3.png',
        'cloud1.png', 'cloud2.png', 'starfield.png',
        'starfield01.png', 'starfield02.png', 'starfield03.png', 'starfield04.png'
    ];
    const lower = new Map(skyNames.map(name => [name.toLowerCase(), name]));
    for (const name of preferred) {
        if (lower.has(name)) return lower.get(name);
    }
    return [...skyNames].sort((a, b) => a.localeCompare(b))[0];
}


function getCropTargetSize(
    width,
    height
) {

    const smallestSide =
        Math.min(
            Number(width),
            Number(height)
        );


    const possibleSizes =
        VALID_SIZES.filter(
            size =>
                size <= smallestSide
        );


    if (
        possibleSizes.length === 0
    ) {

        return null;
    }


    return Math.max(
        ...possibleSizes
    );
}


async function findInvalidSquareTextures(
    textures
) {

    const invalid = [];

    await Promise.all(
        textures.map(
            async texture => {

                const metadata =
                    await sharp(
                        texture.imagePath
                    ).metadata();

                const width =
                    metadata.width;

                const height =
                    metadata.height;

                if (
                    !width ||
                    !height
                ) {

                    throw new Error(
                        `Could not detect the resolution of ${texture.imageName}.`
                    );
                }


                const validSquare =
                    width === height &&
                    VALID_SIZES.includes(
                        width
                    );

                if (
                    validSquare
                ) {

                    return;
                }


                const targetSize =
                    getCropTargetSize(
                        width,
                        height
                    );


                if (
                    !targetSize
                ) {

                    throw new Error(
                        `${texture.imageName} it has resolution ${width}x${height} and there isnt an allowed resolution (${VALID_SIZES.map(size => `${size}x${size}`).join(', ')}) that can be obtained through trimming`
                    );
                }


                invalid.push({
                    ...texture,
                    width,
                    height,
                    targetSize
                });
            }
        )
    );


    return invalid;
}


async function cropTextureToSquare(
    imagePath,
    targetSize
) {

    const tempPath =
        `${imagePath}.cropping.tmp.png`;


    await sharp(
        imagePath
    )
        .extract({
            left: 0,
            top: 0,
            width: targetSize,
            height: targetSize
        })
        .png()
        .toFile(
            tempPath
        );


    fs.renameSync(
        tempPath,
        imagePath
    );
}


async function confirmCropInvalidTextures(_context, invalidTextures) {
    return Array.isArray(invalidTextures) && invalidTextures.length > 0;
}


async function createTexture(
    inputPath,
    outputPath
) {

    await sharp(
        inputPath
    )
        .ensureAlpha()
        .resize(
            FINAL_SIZE,
            FINAL_SIZE,
            {
                kernel:
                    sharp.kernel.nearest
            }
        )
        .png()
        .toFile(
            outputPath
        );
}


// ============================================================
// BUILD JSON
// ============================================================

function buildFinalPack(
    generatedAssets,
    woolAssets,
    selectedResources
) {

    const result =
        JSON.parse(
            JSON.stringify(
                BASE_PACK
            )
        );


    const selectedSet =
        new Set(
            selectedResources || []
        );


    // ========================================================
    // ITEMS
    // ========================================================

    for (
        const imageName of REQUIRED_IMAGES
    ) {

        if (
            !selectedSet.has(
                `item:${imageName}`
            )
        ) {

            continue;
        }


        const mapping =
            IMAGE_MAPPINGS[
                imageName
            ];

        const generated =
            generatedAssets[
                imageName
            ];


        if (
            !mapping ||
            !generated
        ) {

            continue;
        }


        for (
            const field of mapping.mesh
        ) {

            if (
                generated.meshId
            ) {

                result[field] =
                    String(
                        generated.meshId
                    );
            }
        }


        for (
            const field of mapping.texture
        ) {

            if (
                generated.textureId
            ) {

                result[field] =
                    String(
                        generated.textureId
                    );
            }
        }
    }


    // ========================================================
    // WOOL
    // ========================================================

    for (
        const woolName of Object.keys(
            woolAssets
        )
    ) {

        if (
            !selectedSet.has(
