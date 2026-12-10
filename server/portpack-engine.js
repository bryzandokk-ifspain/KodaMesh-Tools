const fs = require('fs');
const path = require('path');
const os = require('os');
const AdmZip = require('adm-zip');
const { runSkyOverlayOnly, runBlocksOverlayOnly } = require('./overlay-engine');

const ROBLOX_API_KEY = process.env.ROBLOX_API_KEY || '';
const ROBLOX_CREATOR_ID = process.env.ROBLOX_CREATOR_ID || '';
const ROBLOX_IS_GROUP = String(process.env.ROBLOX_IS_GROUP || '').toLowerCase() === 'true';

async function defaultUploadPngToRoblox(pngBuffer, displayName) {
  if (!ROBLOX_API_KEY) {
    throw new Error('ROBLOX_API_KEY is missing from environment variables.');
  }
  if (!ROBLOX_CREATOR_ID) {
    throw new Error('ROBLOX_CREATOR_ID is missing from environment variables.');
  }

  const creator = ROBLOX_IS_GROUP
    ? { groupId: String(ROBLOX_CREATOR_ID) }
    : { userId: String(ROBLOX_CREATOR_ID) };

  const requestData = {
    assetType: 'Image',
    displayName: String(displayName || `KodaMesh_${Date.now()}`),
    description: 'Asset uploaded by KodaMesh Overlay Engine',
    creationContext: { creator }
  };

  const form = new FormData();
  form.append('request', JSON.stringify(requestData));
  form.append('fileContent', new Blob([pngBuffer], { type: 'image/png' }), `${displayName || 'image'}.png`);

  const createRes = await fetch('https://apis.roblox.com/assets/v1/assets', {
    method: 'POST',
    headers: { 'x-api-key': ROBLOX_API_KEY },
    body: form
  });

  const createText = await createRes.text();
  let createJson = {};
  try {
    createJson = createText ? JSON.parse(createText) : {};
  } catch (_) {
    throw new Error(`Invalid Roblox upload JSON (HTTP ${createRes.status}): ${createText.slice(0, 300)}`);
  }

  if (!createRes.ok) {
    throw new Error(`Roblox upload failed (HTTP ${createRes.status}): ${JSON.stringify(createJson)}`);
  }

  const operationPath = createJson.path;
  const operationId = operationPath ? String(operationPath).split('/').pop() : '';
  if (!operationId) {
    throw new Error(`Missing Roblox operation ID: ${JSON.stringify(createJson)}`);
  }

  for (let attempt = 1; attempt <= 60; attempt++) {
    await new Promise(r => setTimeout(r, 1200));

    const opRes = await fetch(`https://apis.roblox.com/assets/v1/operations/${operationId}`, {
      method: 'GET',
      headers: { 'x-api-key': ROBLOX_API_KEY }
    });

    const opText = await opRes.text();
    let opJson = {};
    try {
      opJson = opText ? JSON.parse(opText) : {};
    } catch (_) {
      throw new Error(`Invalid Roblox operation JSON (HTTP ${opRes.status}): ${opText.slice(0, 300)}`);
    }

    if (!opRes.ok) {
      throw new Error(`Roblox operation check failed (HTTP ${opRes.status}): ${JSON.stringify(opJson)}`);
    }

    if (opJson.done) {
      if (opJson.error) {
        throw new Error(`Roblox asset processing failed: ${JSON.stringify(opJson.error)}`);
      }
      const assetId = opJson.response?.assetId;
      if (!assetId) {
        throw new Error(`Roblox completed operation without assetId: ${JSON.stringify(opJson)}`);
      }
      return String(assetId);
    }
  }

  throw new Error('Timed out waiting for Roblox asset creation.');
}

async function processStandardPack(zipBuffer, options = {}) {
  const onLog = typeof options.onLog === 'function' ? options.onLog : () => {};
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodamesh-pack-'));
  try {
    onProgress(20, 'Extracting resource pack');
    onLog('> Extracting ZIP archive...');
    const zip = new AdmZip(zipBuffer);
    zip.extractAllTo(tempDir, true);

    onProgress(70, 'Building pack JSON');
    onLog('> Standard pack processing completed');

    return {
      compressedJson: '{}',
      mainJson: '{}'
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (_) {}
  }
}

async function portpack(zipBuffer, options = {}) {
  const overlayType = String(options?.overlayType || '').trim().toLowerCase();
  const uploadHandler = typeof options?.uploadPngBuffer === 'function'
    ? options.uploadPngBuffer
    : defaultUploadPngToRoblox;

  if (overlayType === 'sky') {
    if (typeof options.onProgress === 'function') options.onProgress(25, 'Scanning sky textures');
    if (typeof options.onLog === 'function') options.onLog('> Running Sky Overlay only (ignoring other pack files)');

    const overlayJson = await runSkyOverlayOnly(zipBuffer, {
      onLog: options.onLog,
      onPreviews: options.onPreviews,
      selectSky: options.selectSky,
      uploadPngBuffer: uploadHandler
    });

    if (typeof options.onProgress === 'function') options.onProgress(100, 'Sky Overlay completed');
    if (typeof options.onLog === 'function') options.onLog('> KodaMesh finished successfully');

    return {
      overlayJson,
      compressedJson: overlayJson,
      mainJson: overlayJson
    };
  }

  if (overlayType === 'blocks') {
    if (typeof options.onProgress === 'function') options.onProgress(25, 'Scanning wool textures');
    if (typeof options.onLog === 'function') options.onLog('> Running Blocks Overlay only (ignoring other pack files)');

    const overlayJson = await runBlocksOverlayOnly(zipBuffer, {
      onLog: options.onLog,
      uploadPngBuffer: uploadHandler
    });

    if (typeof options.onProgress === 'function') options.onProgress(100, 'Blocks Overlay completed');
    if (typeof options.onLog === 'function') options.onLog('> KodaMesh finished successfully');

    return {
      overlayJson,
      compressedJson: overlayJson,
      mainJson: overlayJson
    };
  }

  return await processStandardPack(zipBuffer, options);
}

module.exports = {
  portpack,
  runPortPack: portpack,
  processStandardPack
};
