const sharp = require('sharp');
const unzipper = require('unzipper');

const OVERLAY_SKY_SOURCES = [
  'cloud1.png', 'cloud2.png', 'starfield01.png', 'starfield02.png',
  'starfield03.png', 'starfield04.png', 'skybox.png', 'skybox1.png',
  'skybox2.png', 'skybox3.png', 'starfield.png'
];

const OVERLAY_SKY_FACES = [
  { name: 'SkyBottom', left: 0, top: 0 },
  { name: 'SkyTop',    left: 1, top: 0 },
  { name: 'SkyLeft',   left: 2, top: 0 },
  { name: 'SkyBack',   left: 0, top: 1 },
  { name: 'SkyRight',  left: 1, top: 1 },
  { name: 'SkyFront',  left: 2, top: 1 }
];

const OVERLAY_WOOL_MAP = {
  'wool_colored_green.png':  'ClayGreen',
  'wool_colored_blue.png':   'ClayBlue',
  'wool_colored_orange.png': 'ClayOrange',
  'wool_colored_gray.png':   'ClayGrey',
  'wool_colored_cyan.png':   'ClayCyan',
  'wool_colored_yellow.png': 'ClayYellow',
  'wool_colored_purple.png': 'ClayPurple',
  'wool_colored_red.png':    'ClayRed'
};

const OVERLAY_CLAY_MAP = {
  'hardened_clay_stained_green.png':  'ClayGreen',
  'hardened_clay_stained_blue.png':   'ClayBlue',
  'hardened_clay_stained_orange.png': 'ClayOrange',
  'hardened_clay_stained_gray.png':   'ClayGrey',
  'hardened_clay_stained_cyan.png':   'ClayCyan',
  'hardened_clay_stained_yellow.png': 'ClayYellow',
  'hardened_clay_stained_purple.png': 'ClayPurple',
  'hardened_clay_stained_red.png':    'ClayRed'
};

async function runSkyOverlayOnly(zipBuffer, { onLog, onPreviews, selectSky, uploadPngBuffer }) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new Error('Invalid or empty ZIP buffer.');
  }
  if (typeof uploadPngBuffer !== 'function') {
    throw new Error('Missing uploadPngBuffer handler for Sky Overlay.');
  }

  const dir = await unzipper.Open.buffer(zipBuffer);
  const skyFiles = {};

  for (const file of dir.files) {
    if (!file || file.type === 'Directory') continue;
    const norm = String(file.path).replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
    const match = OVERLAY_SKY_SOURCES.find(n =>
      norm.endsWith(`/assets/minecraft/mcpatcher/sky/world0/${n}`) ||
      norm === `assets/minecraft/mcpatcher/sky/world0/${n}`
    );
    if (match && !skyFiles[match]) {
      skyFiles[match] = file;
    }
  }

  const foundNames = Object.keys(skyFiles);
  if (!foundNames.length) {
    throw new Error('No sky images found inside assets/minecraft/mcpatcher/sky/world0.');
  }

  const previews = [];
  for (const skyName of foundNames) {
    const rawBuf = await skyFiles[skyName].buffer();
    const previewPng = await sharp(rawBuf)
      .resize(512, 512, { fit: 'inside' })
      .png()
      .toBuffer();

    previews.push({
      name: skyName,
      src: `data:image/png;base64,${previewPng.toString('base64')}`
    });
  }

  if (typeof onPreviews === 'function') {
    onPreviews(previews);
  }
  if (typeof onLog === 'function') {
    onLog(`> Found skies (${foundNames.length}): ${foundNames.join(', ')}`);
  }

  const chosenName = typeof selectSky === 'function'
    ? await selectSky(foundNames, previews)
    : foundNames[0];

  const selectedEntry = skyFiles[chosenName] || skyFiles[foundNames[0]];
  const sourceBuffer = await selectedEntry.buffer();
  const meta = await sharp(sourceBuffer).metadata();

  if (!meta.width || !meta.height || meta.width % 3 !== 0 || meta.height % 2 !== 0) {
    throw new Error(`Invalid 3x2 sky resolution (${meta.width}x${meta.height}) in ${chosenName}.`);
  }

  const faceW = meta.width / 3;
  const faceH = meta.height / 2;
  const result = {};

  await Promise.all(OVERLAY_SKY_FACES.map(async face => {
    const facePng = await sharp(sourceBuffer)
      .extract({
        left: face.left * faceW,
        top: face.top * faceH,
        width: faceW,
        height: faceH
      })
      .resize(1024, 1024, {
        fit: 'fill',
        kernel: sharp.kernel.lanczos3
      })
      .png({ compressionLevel: 9 })
      .toBuffer();

    const assetId = await uploadPngBuffer(facePng, `Overlay_${face.name}_${Date.now()}`);
    result[face.name] = String(assetId);
    if (typeof onLog === 'function') {
      onLog(`> Uploaded ${face.name}: ${result[face.name]}`);
    }
  }));

  return JSON.stringify({
    SkyBack: result.SkyBack,
    SkyRight: result.SkyRight,
    SkyLeft: result.SkyLeft,
    SkyBottom: result.SkyBottom,
    SkyTop: result.SkyTop,
    SkyFront: result.SkyFront
  }, null, 2);
}

async function runBlocksOverlayOnly(zipBuffer, { onLog, uploadPngBuffer, woolToClay = false }) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new Error('Invalid or empty ZIP buffer.');
  }
  if (typeof uploadPngBuffer !== 'function') {
    throw new Error('Missing uploadPngBuffer handler for Blocks Overlay.');
  }

  const useClay = Boolean(woolToClay);
  const activeMap = useClay ? OVERLAY_CLAY_MAP : OVERLAY_WOOL_MAP;
  const targetNames = Object.keys(activeMap);

  if (typeof onLog === 'function' && useClay) {
    onLog('> Blocks option active: Cambiar wool a clay (using hardened_clay_stained_*)');
  }

  const dir = await unzipper.Open.buffer(zipBuffer);
  const blockFiles = {};

  for (const file of dir.files) {
    if (!file || file.type === 'Directory') continue;
    const norm = String(file.path).replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
    for (const fileName of targetNames) {
      if (
        norm.endsWith(`/assets/minecraft/textures/blocks/${fileName}`) ||
        norm === `assets/minecraft/textures/blocks/${fileName}`
      ) {
        if (!blockFiles[fileName]) {
          blockFiles[fileName] = file;
        }
      }
    }
  }

  const output = {
    ClayGreen: '0',
    ClayBlue: '0',
    ClayOrange: '0',
    ClayGrey: '0',
    ClayCyan: '0',
    ClayYellow: '0',
    ClayPurple: '0',
    ClayRed: '0'
  };

  // Cada bloque se procesa por separado: los que se encuentran reciben su ID,
  // y los que faltan (o no se pudieron procesar/subir) se quedan en "0".
  // Un bloque con problemas nunca cancela el resultado de los demás.
  let uploadedCount = 0;
  await Promise.all(Object.entries(activeMap).map(async ([fileName, fieldName]) => {
    const entry = blockFiles[fileName];
    if (!entry) {
      if (typeof onLog === 'function') {
        onLog(`! Missing ${fileName}, keeping "0"`);
      }
      return;
    }

    try {
      const rawBuf = await entry.buffer();
      const resizedPng = await sharp(rawBuf)
        .ensureAlpha()
        .resize(1024, 1024, {
          fit: 'fill',
          kernel: sharp.kernel.nearest
        })
        .png({ compressionLevel: 9 })
        .toBuffer();

      const assetId = await uploadPngBuffer(resizedPng, `Overlay_${fieldName}_${Date.now()}`);
      output[fieldName] = String(assetId);
      uploadedCount++;
      if (typeof onLog === 'function') {
        onLog(`> Uploaded ${fileName} -> ${fieldName}: ${output[fieldName]}`);
      }
    } catch (blockError) {
      output[fieldName] = '0';
      if (typeof onLog === 'function') {
        const reason = String(blockError?.message || blockError || 'unknown error').slice(0, 140);
        onLog(`! Could not use ${fileName} (${reason}), keeping "0"`);
      }
    }
  }));

  if (typeof onLog === 'function') {
    const total = targetNames.length;
    if (uploadedCount === 0) {
      onLog(`! No block textures were uploaded (0/${total}). Every ID is "0".`);
    } else {
      onLog(`> Blocks done: ${uploadedCount}/${total} uploaded, ${total - uploadedCount} left as "0"`);
    }
  }

  return JSON.stringify(output, null, 2);
}

module.exports = {
  runSkyOverlayOnly,
  runBlocksOverlayOnly
};
