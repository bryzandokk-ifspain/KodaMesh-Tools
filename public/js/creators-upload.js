// public/js/creators-upload.js
const STEPS = ['Upload', 'Info', 'Details', 'Images', 'Visibility'];
const ALLOWED_EXT = ['.txt', '.md', '.json'];
const MAX_IMAGES = 3;
const MAX_TAGS = 3;
const SLOW_PARSE_THRESHOLD_MS = 5000;

export const REQUIRED_BRIDGE_ITEMS = [
  'bow_standby.png', 'diamond.png', 'diamond_sword.png', 'diamond_pickaxe.png',
  'diamond_axe.png', 'emerald.png', 'ender_pearl.png', 'gold_sword.png',
  'gold_pickaxe.png', 'gold_axe.png', 'iron_ingot.png', 'wood_pickaxe.png',
  'wood_sword.png', 'wood_axe.png', 'apple_golden.png', 'fireball.png'
];

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('No se pudo leer la imagen.'));
    reader.readAsDataURL(file);
  });
}

function validateBridgeDuelsJson(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('El contenido debe ser un objeto JSON válido de Bridge Duels.');
  }
  const source = parsed.items || parsed.textures || parsed.assets || parsed;
  if (!source || typeof source !== 'object') {
    throw new Error('No se encontraron IDs de ítems dentro del JSON.');
  }
  const matched = REQUIRED_BRIDGE_ITEMS.filter(key => {
    const base = key.replace(/\.png$/i, '');
    const entry = source[key] || source[base];
    return entry && typeof entry === 'object' && (entry.textureId || entry.meshContentId || entry.id);
  });
  if (matched.length === 0) {
    throw new Error('El JSON no parece un pack de Bridge Duels con IDs (textureId / meshContentId).');
  }
  return { matchedCount: matched.length, source };
}

export class CreatorsPackFlow {
  constructor({ apiBase = '', onSaved } = {}) {
    this.apiBase = String(apiBase || '').replace(/\/$/, '');
    this.onSaved = onSaved;
    this.step = 0;
    this.tags = [];
    this.images = [];
    this.draft = this.createEmptyDraft();
    this.reviewPollTimer = null;
    this.mountChrome();
    this.startReviewPolling();
  }

  createEmptyDraft() {
    return {
      rawText: '',
      parsed: null,
      matchedItems: 0,
      name: '',
      creator: '',
      summary: '',
      description: '',
      resolution: '16x',
      visibility: 'private'
    };
  }

  mountChrome() {
    if (!document.getElementById('km-review-bar')) {
      const bar = document.createElement('div');
      bar.id = 'km-review-bar';
      bar.className = 'km-review-bar';
      bar.innerHTML = `
        <div class="km-review-bar__meta">
          <span id="km-review-text">Revisando pack...</span>
          <span id="km-review-pct">0%</span>
        </div>
        <div class="km-review-bar__track">
          <div class="km-review-bar__fill" id="km-review-fill"></div>
        </div>
      `;
      document.body.appendChild(bar);
    }

    if (!document.getElementById('km-upload-backdrop')) {
      const backdrop = document.createElement('div');
      backdrop.id = 'km-upload-backdrop';
      backdrop.className = 'km-modal-backdrop';
      backdrop.innerHTML = '<div class="km-modal" id="km-upload-modal" role="dialog" aria-modal="true"></div>';
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) this.close();
      });
      document.body.appendChild(backdrop);
    }

    if (!document.getElementById('km-detail-backdrop')) {
      const detailBackdrop = document.createElement('div');
      detailBackdrop.id = 'km-detail-backdrop';
      detailBackdrop.className = 'km-modal-backdrop';
      detailBackdrop.innerHTML = '<div class="km-modal" id="km-detail-modal" role="dialog" aria-modal="true"></div>';
      detailBackdrop.addEventListener('click', (e) => {
        if (e.target === detailBackdrop) this.closeDetail();
      });
      document.body.appendChild(detailBackdrop);
    }
  }

  open(reset = false) {
    if (reset) {
      this.step = 0;
      this.tags = [];
      this.images = [];
      this.draft = this.createEmptyDraft();
    }
    document.getElementById('km-upload-backdrop').classList.add('is-open');
    this.renderStep();
  }

  close() {
    document.getElementById('km-upload-backdrop').classList.remove('is-open');
  }

  closeDetail() {
    document.getElementById('km-detail-backdrop').classList.remove('is-open');
  }

  async parseBridgeJson(rawText) {
    const trimmed = String(rawText || '').trim();
    if (!trimmed) throw new Error('Sube o pega un JSON de Bridge Duels.');

    const slowWrap = document.getElementById('km-slow-bar');
    const slowProgress = document.getElementById('km-parse-progress');
    const slowPct = document.getElementById('km-slow-pct');

    const start = performance.now();
    let intervalId = null;
    const thresholdTimer = setTimeout(() => {
      if (slowWrap) slowWrap.classList.add('is-visible');
      let pct = 1;
      intervalId = setInterval(() => {
        pct = Math.min(95, pct + 6);
        if (slowProgress) slowProgress.value = pct;
        if (slowPct) slowPct.textContent = `${pct}%`;
      }, 250);
    }, SLOW_PARSE_THRESHOLD_MS);

    try {
      const localObj = JSON.parse(trimmed);
      let parsed = localObj;
      let matchedItems = 0;

      if (localObj && localObj.t === 'buffer' && typeof localObj.zbase64 === 'string') {
        const res = await fetch(`${this.apiBase}/api/creators-packs/parse`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rawText: trimmed })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.parsed) {
          throw new Error(data.error || 'No se pudo descomprimir el zbase64.');
        }
        parsed = data.parsed;
        matchedItems = Number(data.matchedItems || 0);
      } else {
        const meta = validateBridgeDuelsJson(localObj);
        matchedItems = meta.matchedCount;
      }

      if (slowProgress) slowProgress.value = 100;
      if (slowPct) slowPct.textContent = '100%';
      return { parsed, matchedItems };
    } finally {
      clearTimeout(thresholdTimer);
      clearInterval(intervalId);
      if (performance.now() - start <= SLOW_PARSE_THRESHOLD_MS && slowWrap) {
        slowWrap.classList.remove('is-visible');
      }
    }
  }

  renderStep() {
    const modal = document.getElementById('km-upload-modal');
    const nav = `
      <div class="km-steps">
        ${STEPS.map((label, i) => {
          const cls = i === this.step ? 'is-active' : (i < this.step ? 'is-done' : '');
          return `<span data-step="${i}" class="${cls}">${i + 1}. ${label}</span>`;
        }).join('')}
      </div>
    `;

    let body = '';
    if (this.step === 0) {
      body = `
        <div class="km-dropzone" id="km-dropzone">
          <p style="margin:0 0 8px;">Arrastra o elige un archivo <strong>.txt, .md o .json</strong></p>
          <input type="file" id="km-file-input" accept=".txt,.md,.json,text/plain,text/markdown,application/json" />
          <p class="km-hint">Cualquier otro formato será rechazado.</p>
        </div>
        <label class="km-field">
          Pegar o escribir JSON de Bridge Duels
          <textarea class="km-textarea" id="km-json-paste" rows="7" placeholder='{"items":{"diamond_sword":{"textureId":"rbxassetid://...","meshContentId":"rbxassetid://..."}}}'>${escapeHtml(this.draft.rawText)}</textarea>
        </label>
        <div class="km-slow-bar" id="km-slow-bar">
          <div class="km-slow-bar__label">
            <span>Descomprimiendo / validando JSON...</span>
            <span id="km-slow-pct">1%</span>
          </div>
          <progress id="km-parse-progress" max="100" value="1"></progress>
        </div>
        <p class="km-error" id="km-upload-error"></p>
      `;
    } else if (this.step === 1) {
      body = `
        <label class="km-field">
          Nombre del pack
          <input class="km-input" id="km-name" maxlength="80" value="${escapeHtml(this.draft.name)}" placeholder="Ej. ZansBlack 16x" />
        </label>
        <label class="km-field">
          Nombre de creador / packer
          <input class="km-input" id="km-creator" maxlength="60" value="${escapeHtml(this.draft.creator)}" placeholder="Ej. zansblack" />
        </label>
        <label class="km-field">
          Resumen (máx. 280)
          <input class="km-input" id="km-summary" maxlength="280" value="${escapeHtml(this.draft.summary)}" placeholder="Frase corta para la tarjeta" />
        </label>
        <label class="km-field">
          Descripción
          <textarea class="km-textarea" id="km-desc" rows="4" maxlength="2000" placeholder="Detalles del pack para la ventana de información...">${escapeHtml(this.draft.description)}</textarea>
        </label>
        <p class="km-error" id="km-info-error"></p>
      `;
    } else if (this.step === 2) {
      const canAddTag = this.tags.length < MAX_TAGS;
      body = `
        <label class="km-field">
          Resolución
          <input class="km-input" id="km-res" value="${escapeHtml(this.draft.resolution)}" placeholder="16x" />
        </label>
        <label class="km-field">
          Tags (${this.tags.length}/${MAX_TAGS})
          <input class="km-input" id="km-tag-input" ${canAddTag ? '' : 'disabled'} placeholder="${canAddTag ? 'Escribe un tag y pulsa Enter' : 'Límite de 3 tags alcanzado'}" />
        </label>
        <div class="km-tags" id="km-tags-list">
          ${this.tags.map((tag, idx) => `
            <span class="km-tag-chip">
              ${escapeHtml(tag)}
              <button type="button" data-remove-tag="${idx}" aria-label="Eliminar tag">×</button>
            </span>
          `).join('')}
        </div>
      `;
    } else if (this.step === 3) {
      const remaining = MAX_IMAGES - this.images.length;
      body = `
        <p class="km-hint">Sube hasta <strong>3 imágenes 9:16</strong> o genera las 2 previews transparentes desde Blender.</p>
        <div class="km-images-actions">
          <input type="file" id="km-img-input" accept="image/png,image/jpeg,image/webp" multiple ${remaining <= 0 ? 'disabled' : ''} />
          <button type="button" class="km-btn km-btn--primary" id="km-gen-preview">Generate preview</button>
        </div>
        <p class="km-error" id="km-images-error"></p>
        <div class="km-images-grid" id="km-img-preview">
          ${this.images.map((img, idx) => `
            <div class="km-img-card">
              <img src="${escapeHtml(img.url)}" alt="${escapeHtml(img.name || `Imagen ${idx + 1}`)}" />
              <div class="km-img-card__bar">
                <span>${img.generated ? `Render ${idx + 1}` : `Subida ${idx + 1}`}</span>
                <span style="display:flex;gap:8px;align-items:center;">
                  <a href="${escapeHtml(img.url)}" download="kodamesh-preview-${idx + 1}.png" style="color:var(--km-gold);text-decoration:none;">DL</a>
                  <button type="button" data-remove-img="${idx}" style="border:0;background:transparent;color:var(--km-danger);cursor:pointer;">×</button>
                </span>
              </div>
            </div>
          `).join('')}
        </div>
      `;
    } else {
      const isPrivate = this.draft.visibility === 'private';
      body = `
        <div class="km-vis-options">
          <label class="km-vis-card ${isPrivate ? 'is-selected' : ''}">
            <input type="radio" name="km-vis" value="private" ${isPrivate ? 'checked' : ''} />
            <span class="km-dot km-dot--private" style="position:static;"></span>
            <div>
              <strong>Private</strong>
              <div class="km-hint" style="margin:0;">Aparece en Creators packs con punto azul.</div>
            </div>
          </label>
          <label class="km-vis-card ${!isPrivate ? 'is-selected' : ''}">
            <input type="radio" name="km-vis" value="public" ${!isPrivate ? 'checked' : ''} />
            <span class="km-dot km-dot--public" style="position:static;"></span>
            <div>
              <strong>Public</strong>
              <div class="km-hint" style="margin:0;">Visible para todos con punto verde tras 1 min de revisión.</div>
            </div>
          </label>
        </div>
        <p class="km-error" id="km-vis-error"></p>
      `;
    }

    modal.innerHTML = `
      <div class="km-modal__head">
        <h3 class="km-modal__title">Upload Pack</h3>
        <button type="button" class="km-btn" id="km-close">✕</button>
      </div>
      ${nav}
      ${body}
      <div class="km-footer">
        <button type="button" class="km-btn" id="km-back" ${this.step === 0 ? 'disabled' : ''}>Back</button>
        <button type="button" class="km-btn km-btn--primary" id="km-next">${this.step === 4 ? 'Save draft' : 'Next'}</button>
      </div>
    `;

    this.bindStepEvents();
  }

  bindStepEvents() {
    document.getElementById('km-close').onclick = () => this.close();
    document.getElementById('km-back').onclick = () => {
      this.collectCurrentStep();
      this.step = Math.max(0, this.step - 1);
      this.renderStep();
    };
    document.getElementById('km-next').onclick = () => this.handleNext();

    if (this.step === 0) {
      const dropzone = document.getElementById('km-dropzone');
      const fileInput = document.getElementById('km-file-input');
      const errEl = document.getElementById('km-upload-error');

      const loadFile = async (file) => {
        if (!file) return;
        const lower = file.name.toLowerCase();
        if (!ALLOWED_EXT.some(ext => lower.endsWith(ext))) {
          errEl.textContent = 'Formato no permitido. Solo .txt, .md o .json.';
          fileInput.value = '';
          return;
        }
        errEl.textContent = '';
        this.draft.rawText = await file.text();
        document.getElementById('km-json-paste').value = this.draft.rawText;
      };

      fileInput?.addEventListener('change', (e) => loadFile(e.target.files?.[0]));
      dropzone?.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropzone.classList.add('is-dragover');
      });
      dropzone?.addEventListener('dragleave', () => dropzone.classList.remove('is-dragover'));
      dropzone?.addEventListener('drop', (e) => {
        e.preventDefault();
        dropzone.classList.remove('is-dragover');
        loadFile(e.dataTransfer?.files?.[0]);
      });
    }

    if (this.step === 2) {
      const tagInput = document.getElementById('km-tag-input');
      tagInput?.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const clean = tagInput.value.trim().toLowerCase().slice(0, 24);
        if (!clean || this.tags.length >= MAX_TAGS || this.tags.includes(clean)) return;
        this.tags.push(clean);
        this.renderStep();
      });
      document.querySelectorAll('[data-remove-tag]').forEach((btn) => {
        btn.onclick = () => {
          const idx = Number(btn.dataset.removeTag);
          this.tags.splice(idx, 1);
          this.renderStep();
        };
      });
    }

    if (this.step === 3) {
      const errEl = document.getElementById('km-images-error');
      document.getElementById('km-img-input')?.addEventListener('change', async (e) => {
        const files = [...(e.target.files || [])].slice(0, MAX_IMAGES - this.images.length);
        for (const file of files) {
          const url = await readFileAsDataUrl(file);
          this.images.push({ name: file.name, url, generated: false });
        }
        this.renderStep();
      });

      document.getElementById('km-gen-preview')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        errEl.textContent = 'Generando 2 previews transparentes en Blender...';
        try {
          const res = await fetch(`${this.apiBase}/api/creators-packs/preview`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              packJson: this.draft.parsed,
              requiredItems: REQUIRED_BRIDGE_ITEMS
            })
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !Array.isArray(data.images) || data.images.length < 2) {
            throw new Error(data.error || 'No se pudieron generar las 2 previews.');
          }
          this.images = data.images.slice(0, 2).map((url, i) => ({
            name: `preview_${i + 1}.png`,
            url,
            generated: true
          }));
          errEl.textContent = '';
          this.renderStep();
        } catch (err) {
          errEl.textContent = err.message || 'Error generando preview.';
        } finally {
          btn.disabled = false;
        }
      });

      document.querySelectorAll('[data-remove-img]').forEach((btn) => {
        btn.onclick = () => {
          this.images.splice(Number(btn.dataset.removeImg), 1);
          this.renderStep();
        };
      });
    }

    if (this.step === 4) {
      document.querySelectorAll('input[name="km-vis"]').forEach((radio) => {
        radio.onchange = () => {
          this.draft.visibility = radio.value;
          this.renderStep();
        };
      });
    }
  }

  collectCurrentStep() {
    if (this.step === 0) this.draft.rawText = document.getElementById('km-json-paste')?.value || '';
    if (this.step === 1) {
      this.draft.name = document.getElementById('km-name')?.value.trim() || '';
      this.draft.creator = document.getElementById('km-creator')?.value.trim() || '';
      this.draft.summary = document.getElementById('km-summary')?.value.trim() || '';
      this.draft.description = document.getElementById('km-desc')?.value.trim() || '';
    }
    if (this.step === 2) {
      this.draft.resolution = document.getElementById('km-res')?.value.trim() || '16x';
    }
    if (this.step === 4) {
      const checked = document.querySelector('input[name="km-vis"]:checked');
      this.draft.visibility = checked ? checked.value : 'private';
    }
  }

  async handleNext() {
    this.collectCurrentStep();

    if (this.step === 0) {
      const errEl = document.getElementById('km-upload-error');
      try {
        const res = await this.parseBridgeJson(this.draft.rawText);
        this.draft.parsed = res.parsed;
        this.draft.matchedItems = res.matchedItems;
      } catch (err) {
        errEl.textContent = err.message || 'JSON inválido.';
        return;
      }
    }

    if (this.step === 1 && !this.draft.name) {
      const errEl = document.getElementById('km-info-error');
      if (errEl) errEl.textContent = 'Pon un nombre para el pack.';
      return;
    }

    if (this.step < 4) {
      this.step += 1;
      this.renderStep();
      return;
    }

    await this.saveDraft();
  }

  async saveDraft() {
    const nextBtn = document.getElementById('km-next');
    const errEl = document.getElementById('km-vis-error');
    if (nextBtn) nextBtn.disabled = true;

    try {
      const payload = {
        name: this.draft.name || 'Untitled Pack',
        creator: this.draft.creator || 'Anonymous',
        summary: this.draft.summary,
        description: this.draft.description,
        resolution: this.draft.resolution || '16x',
        tags: this.tags.slice(0, MAX_TAGS),
        visibility: this.draft.visibility,
        images: this.images.slice(0, MAX_IMAGES),
        parsed: this.draft.parsed
      };

      const res = await fetch(`${this.apiBase}/api/creators-packs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'No se pudo guardar el borrador.');

      this.close();
      this.startReviewPolling();
      if (typeof this.onSaved === 'function') this.onSaved(data);
    } catch (err) {
      if (errEl) errEl.textContent = err.message || 'Error al guardar.';
    } finally {
      if (nextBtn) nextBtn.disabled = false;
    }
  }

  startReviewPolling() {
    if (this.reviewPollTimer) clearInterval(this.reviewPollTimer);
    const poll = async () => {
      try {
        const res = await fetch(`${this.apiBase}/api/creators-packs/review-status`);
        if (!res.ok) return;
        const data = await res.json();
        const active = Array.isArray(data.activeReviews) ? data.activeReviews : [];
        const bar = document.getElementById('km-review-bar');
        const fill = document.getElementById('km-review-fill');
        const text = document.getElementById('km-review-text');
        const pctEl = document.getElementById('km-review-pct');
        if (!bar || !fill || !text || !pctEl) return;

        if (active.length === 0) {
          bar.classList.remove('is-active');
          fill.style.width = '0%';
          return;
        }

        const first = active[0];
        const pct = Math.max(0, Math.min(100, Number(first.percent || 0)));
        bar.classList.add('is-active');
        fill.style.width = `${pct}%`;
        text.textContent = `Revisión de pack "${first.name}" (${active.length} en cola)`;
        pctEl.textContent = `${pct}%`;
      } catch (_) {}
    };
    poll();
    this.reviewPollTimer = setInterval(poll, 2000);
  }

  async openPackDetail(packId) {
    const backdrop = document.getElementById('km-detail-backdrop');
    const modal = document.getElementById('km-detail-modal');
    backdrop.classList.add('is-open');
    modal.innerHTML = '<p class="km-hint">Cargando pack...</p>';

    try {
      const res = await fetch(`${this.apiBase}/api/creators-packs/${encodeURIComponent(packId)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.item) throw new Error(data.error || 'No se pudo abrir el pack.');

      const item = data.item;
      const orderedGallery = item.generatedImages?.length
        ? item.generatedImages.map((url, i) => ({ url, label: `Render ${i + 1}` }))
        : (item.images || []).slice(0, 3).map((img, i) => ({ url: img.url, label: img.name || `Imagen ${i + 1}` }));

      const jsonText = JSON.stringify(item.packJson || {}, null, 2);

      modal.innerHTML = `
        <div class="km-modal__head">
          <div style="display:flex;align-items:center;gap:10px;">
            <span class="km-dot ${item.visibility === 'public' ? 'km-dot--public' : 'km-dot--private'}" style="position:static;"></span>
            <h3 class="km-modal__title">${escapeHtml(item.name)}</h3>
          </div>
          <button type="button" class="km-btn" id="km-detail-close">✕</button>
        </div>
        <div class="km-hint">Por <strong>${escapeHtml(item.creator)}</strong> · ${escapeHtml(item.resolution || '16x')}</div>
        ${item.summary ? `<p style="margin:10px 0 6px;">${escapeHtml(item.summary)}</p>` : ''}
        ${item.description ? `<p class="km-hint" style="white-space:pre-line;">${escapeHtml(item.description)}</p>` : ''}
        ${(item.tags || []).length ? `<div class="km-tags">${item.tags.map(t => `<span class="km-tag-chip">${escapeHtml(t)}</span>`).join('')}</div>` : ''}
        <div class="km-images-grid">
          ${orderedGallery.map(g => `
            <div class="km-img-card">
              <img src="${escapeHtml(g.url)}" alt="${escapeHtml(g.label)}" />
              <div class="km-img-card__bar"><span>${escapeHtml(g.label)}</span></div>
            </div>
          `).join('')}
        </div>
        <div class="km-footer">
          <span class="km-hint" id="km-copy-status">JSON listo para copiar</span>
          <button type="button" class="km-btn km-btn--primary" id="km-copy-json">Copiar JSON</button>
        </div>
      `;

      document.getElementById('km-detail-close').onclick = () => this.closeDetail();
      document.getElementById('km-copy-json').onclick = async () => {
        await navigator.clipboard.writeText(jsonText);
        const st = document.getElementById('km-copy-status');
        if (st) st.textContent = 'JSON copiado al portapapeles.';
      };
    } catch (err) {
      modal.innerHTML = `
        <div class="km-modal__head">
          <h3 class="km-modal__title">Error</h3>
          <button type="button" class="km-btn" id="km-detail-close">✕</button>
        </div>
        <p class="km-error">${escapeHtml(err.message)}</p>
      `;
      document.getElementById('km-detail-close').onclick = () => this.closeDetail();
    }
  }
}

export function renderCreatorsPacksGrid(container, items, onSelect) {
  container.className = 'km-grid-creators';
  if (!Array.isArray(items) || items.length === 0) {
    container.innerHTML = '<p class="km-hint">Todavía no hay packs aprobados en Creators packs.</p>';
    return;
  }

  container.innerHTML = items.map((item) => {
    const cover =
      item.generatedImages?.[1] ||
      item.generatedImages?.[0] ||
      item.images?.[0]?.url ||
      '';
    const dotClass = item.visibility === 'public' ? 'km-dot--public' : 'km-dot--private';
    return `
      <article class="km-creator-card" data-id="${escapeHtml(item.id)}">
        <span class="km-dot ${dotClass}" title="${escapeHtml(item.visibility)}"></span>
        ${cover ? `<img class="km-creator-card__cover" src="${escapeHtml(cover)}" alt="${escapeHtml(item.name)}" />` : '<div class="km-creator-card__cover"></div>'}
        <div class="km-creator-card__body">
          <div class="km-creator-card__title">${escapeHtml(item.name)}</div>
          <div class="km-creator-card__meta">${escapeHtml(item.creator || 'Anonymous')} · ${escapeHtml(item.resolution || '16x')}</div>
        </div>
      </article>
    `;
  }).join('');

  container.querySelectorAll('.km-creator-card').forEach((card) => {
    card.onclick = () => {
      const id = card.dataset.id;
      if (id && typeof onSelect === 'function') onSelect(id);
    };
  });
}
