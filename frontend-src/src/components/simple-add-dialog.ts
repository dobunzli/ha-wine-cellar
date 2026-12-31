// Simple mode: the one-glance bottle add.
//
// Two screens. Photo (front, optional back) reuses the label camera and the
// same recognize_label flow as the full dialog. Then a compact review: the
// recognized details, a bottle count, and the top suggested destination as a
// single big button. Tapping it places the bottles — and if the spot is full
// it makes room automatically (grow_container) without the confirm dialog.
//
// Anything the simple flow can't handle (no AI, full destination that can't
// grow, user wants a specific spot) hands off to the full add-wine-dialog
// via an "open-full" event with the work in progress.

import { LitElement, html, css, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { Wine, Cabinet, WineType, WINE_TYPE_LABELS } from "../models";
import { sharedStyles } from "../styles";
import { resizeImageForStorage } from "../utils/image";
import { Container, placementIn, planSlots } from "../utils/location";
import { suggestDestinations } from "../utils/suggest";
import { defaultBoxSize, growKind } from "../utils/grow";
import "./label-camera";

@customElement("simple-add-dialog")
export class SimpleAddDialog extends LitElement {
  @property({ type: Boolean }) open = false;
  @property({ attribute: false }) hass: any;
  @property({ attribute: false }) cabinets: Cabinet[] = [];
  @property({ attribute: false }) wines: Wine[] = [];
  // The card already knows from get_capabilities; no refetch here.
  @property({ type: Boolean }) hasGemini = false;

  @state() private _step: "photo" | "review" = "photo";
  @state() private _wineData: Partial<Wine> = {};
  @state() private _quantity = 1;
  @state() private _error = "";

  // Label camera state (mirrors the full dialog's front/back flow).
  @state() private _labelLoading = false;
  @state() private _captureStage: "front" | "back" = "front";
  @state() private _frontImageRaw = "";
  @state() private _showBackPrompt = false;

  // Placement / grow in flight (the "Making room…" and "Adding…" states).
  @state() private _busy = false;
  @state() private _busyLabel = "";
  // Destination we are waiting for grown space in. When the card reloads the
  // cabinets (cabinets-changed) we retry the placement against the new size.
  private _pendingGrow: { container: Container; session: number } | null = null;

  // Bumped every time the dialog opens. Label recognition waits up to 45
  // seconds on the AI — the user can close and restart in that time, and a
  // late answer would clobber the next bottle's form. Every async handler
  // here checks the session it started in.
  private _session = 0;

  static styles = [
    sharedStyles,
    css`
      .error-msg {
        color: #c62828;
        font-size: 0.85em;
        margin-top: 8px;
      }

      .loading-spinner {
        display: inline-block;
        width: 24px;
        height: 24px;
        border: 3px solid var(--wc-border);
        border-top-color: var(--wc-primary);
        border-radius: 50%;
        animation: spin 0.8s linear infinite;
      }
      @keyframes spin {
        to {
          transform: rotate(360deg);
        }
      }

      .label-loading {
        text-align: center;
        padding: 20px;
      }
      .label-loading .loading-spinner {
        width: 32px;
        height: 32px;
      }

      .camera-actions {
        display: flex;
        gap: 8px;
        justify-content: center;
        padding: 8px 0;
      }

      .qty-row {
        display: flex;
        align-items: center;
        gap: 12px;
        margin-top: 16px;
      }
      .qty-label {
        font-size: 0.85em;
        color: var(--wc-text-secondary);
      }
      .qty-stepper {
        display: flex;
        align-items: center;
        gap: 4px;
      }
      .qty-btn {
        width: 32px;
        height: 32px;
        border: 1px solid var(--wc-border);
        border-radius: 8px;
        background: none;
        color: var(--wc-text);
        font-size: 1.1em;
        cursor: pointer;
        line-height: 1;
      }
      .qty-btn:hover:not(:disabled) {
        border-color: var(--wc-primary);
        color: var(--wc-primary);
      }
      .qty-btn:disabled {
        opacity: 0.4;
        cursor: default;
      }
      .qty-input {
        width: 56px;
        text-align: center;
        font-weight: 600;
        border: none;
        background: none;
        color: var(--wc-text);
        font-size: 1em;
      }

      .review-thumb {
        width: 72px;
        height: 72px;
        object-fit: cover;
        border-radius: 12px;
        display: block;
        margin: 4px auto 12px;
      }

      .no-ai {
        text-align: center;
        padding: 12px 0;
      }
      .no-ai p {
        font-size: 0.9em;
        color: var(--wc-text-secondary);
        margin: 0 0 12px;
      }

      .no-suggest {
        text-align: center;
        font-size: 0.85em;
        color: var(--wc-text-secondary);
        margin-top: 12px;
      }

      .back-hint {
        text-align: center;
        font-size: 0.85em;
        color: var(--wc-text-secondary);
        margin-bottom: 8px;
      }

      .suggest-hero-btn {
        width: 100%;
        margin-top: 0;
        padding: 14px 16px;
        border: none;
        border-radius: 12px;
        background: var(--wc-primary);
        color: #fff;
        cursor: pointer;
        text-align: left;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .suggest-hero-btn:hover:not(:disabled) {
        filter: brightness(1.08);
      }
      .suggest-hero-btn:disabled {
        opacity: 0.5;
        cursor: default;
      }
      .suggest-hero-where {
        font-size: 1.05em;
        font-weight: 700;
      }
      .suggest-hero-why {
        font-size: 0.8em;
        opacity: 0.9;
      }
      .suggest-hero-space {
        font-size: 0.75em;
        opacity: 0.75;
      }
      .review-actions {
        /* The dialog is a scrollable bottom sheet on phones; pin the confirm
           button + footer to its bottom edge so the primary action is always
           in reach without scrolling. */
        position: sticky;
        bottom: 0;
        background: var(--wc-bg);
        box-shadow: 0 -4px 12px rgba(0, 0, 0, 0.08);
        padding: 12px 20px calc(16px + env(safe-area-inset-bottom, 0px));
      }
      .review-actions .dialog-footer {
        padding: 12px 0 0;
      }
      @media (max-width: 599px) {
        .review-actions {
          padding: 10px 16px calc(12px + env(safe-area-inset-bottom, 0px));
        }
      }
    `,
  ];

  updated(changedProps: Map<string, unknown>) {
    // The card reloaded the cabinets after our grow — place into the space
    // we just made (mirrors the full dialog's _runAfterGrow pattern).
    if (changedProps.has("cabinets") && this._pendingGrow) {
      const pending = this._pendingGrow;
      this._pendingGrow = null;
      if (!this.open || pending.session !== this._session) return;
      this._busy = false;
      this._busyLabel = "";
      this._placeIn(pending.container);
      return;
    }
    if (changedProps.has("open") && this.open) {
      this._step = "photo";
      this._wineData = {
        name: "",
        winery: "",
        type: "red",
        vintage: null,
        region: "",
        country: "",
        grape_variety: "",
        retail_price: null,
        notes: "",
      };
      this._quantity = 1;
      this._error = "";
      this._labelLoading = false;
      this._showBackPrompt = false;
      this._captureStage = "front";
      this._frontImageRaw = "";
      this._busy = false;
      this._busyLabel = "";
      this._pendingGrow = null;
      this._session++;
    }
  }

  private _close() {
    this._session++;
    this._pendingGrow = null;
    this._busy = false;
    this._busyLabel = "";
    this.open = false;
    this.dispatchEvent(new CustomEvent("close"));
  }

  // Hand the work in progress to the full add-wine-dialog (the card listens).
  private _openFull(step: "details" | "location", error = "") {
    this._session++;
    this._pendingGrow = null;
    this.dispatchEvent(
      new CustomEvent("open-full", {
        detail: { wine: { ...this._wineData }, quantity: this._quantity, step, error },
        bubbles: true,
        composed: true,
      })
    );
  }

  private _setQuantity(v: number) {
    this._quantity = Math.max(1, Math.min(99, Math.round(v) || 1));
    this._error = "";
  }

  private _backToPhoto() {
    this._step = "photo";
    this._error = "";
    this._labelLoading = false;
    this._showBackPrompt = false;
    this._captureStage = "front";
    this._frontImageRaw = "";
  }

  // --- label camera (same flow as the full dialog) ------------------------

  private _onLabelPhotoCaptured(e: CustomEvent) {
    const image = e.detail.image as string;
    if (this._captureStage === "front") {
      this._frontImageRaw = image;
      this._showBackPrompt = true;
    } else {
      this._finishLabelScan(image);
    }
  }

  private async _finishLabelScan(backImageRaw?: string) {
    const session = this._session;
    this._showBackPrompt = false;
    this._labelLoading = true;
    this._error = "";
    try {
      const result = await this.hass.callWS({
        type: "wine_cellar/recognize_label",
        image: this._frontImageRaw,
        ...(backImageRaw ? { back_image: backImageRaw } : {}),
      });
      if (session !== this._session) return;
      if (result.result) {
        const thumbUrl = await resizeImageForStorage(this._frontImageRaw);
        const backThumbUrl = backImageRaw
          ? await resizeImageForStorage(backImageRaw)
          : "";
        const r = result.result;
        this._wineData = {
          name: r.name || "",
          winery: r.winery || "",
          type: r.type || "red",
          vintage: r.vintage,
          region: r.region || "",
          country: r.country || "",
          grape_variety: r.grape_variety || "",
          disposition: r.disposition || "",
          drink_by: r.drink_by || "",
          drink_window: r.drink_window || "",
          description: r.description || "",
          retail_price: r.estimated_price || null,
          ai_ratings: r.ai_ratings || null,
          notes: r.notes || "",
          barcode: r.barcode || "",
          image_url: thumbUrl,
          back_image_url: backThumbUrl,
          ai_updated_at: new Date().toISOString(),
          ai_checked_at: new Date().toISOString(),
        };
        this._captureStage = "front";
        this._frontImageRaw = "";
        this._step = "review";
      } else {
        const errorDetail = result.error || "Unknown error";
        console.error("Wine Cellar: label recognition failed:", errorDetail);
        this._captureStage = "front";
        this._frontImageRaw = "";
        this._error = `Label recognition failed: ${errorDetail}`;
      }
    } catch (err: any) {
      if (session !== this._session) return;
      const msg = err?.message || String(err);
      console.error("Wine Cellar: label recognition error:", msg);
      this._captureStage = "front";
      this._frontImageRaw = "";
      this._error = `Label recognition error: ${msg}`;
    }
    this._labelLoading = false;
  }

  // --- placement, auto-grow, add ------------------------------------------

  private _canAutoGrow(container: Container): boolean {
    const cabinet = this.cabinets.find((c) => c.id === container.cabinetId);
    const zone = container.kind === "zone" ? container.zone : "";
    const kind = growKind(cabinet, zone);
    return kind === "bin" || kind === "box";
  }

  // Put the chosen quantity into a destination. Free slot(s): add straight
  // away. Short or full: make room automatically (simple mode skips the
  // confirm dialog), then place into the grown space.
  private _placeIn(container: Container) {
    try {
      const cabinet = this.cabinets.find((c) => c.id === container.cabinetId);
      const patch = placementIn(container, cabinet, this.wines);
      if (patch) {
        this._error = "";
        this._wineData = { ...this._wineData, ...patch };
        const slots = planSlots(this._wineData, this.cabinets, this.wines, this._quantity);
        if (slots.length >= this._quantity) {
          this._doAdd();
          return;
        }
        this._tryGrow(container, this._quantity - slots.length);
        return;
      }
      this._tryGrow(container, this._quantity);
    } catch (err: any) {
      // Never let a data-shape surprise kill the click silently: show it.
      this._busy = false;
      this._busyLabel = "";
      this._pendingGrow = null;
      console.error("Wine Cellar: placement failed:", err);
      this._error = `Could not place the bottle (${err?.message || err}). Choose another location.`;
    }
  }

  private _tryGrow(container: Container, needed: number) {
    const session = this._session;
    const cabinet = this.cabinets.find((c) => c.id === container.cabinetId);
    const zone = container.kind === "zone" ? container.zone : "";
    const kind = growKind(cabinet, zone);
    if (!kind) {
      this._error = "That destination is full, and it can't be made bigger. Choose another location.";
      return;
    }
    if (kind === "depth") {
      this._error = `${cabinet!.name} slot is full — deepening a whole rack needs confirmation. Choose another location.`;
      return;
    }
    this._error = "";
    this._busy = true;
    this._busyLabel = `Making room in ${cabinet!.name}…`;
    this.hass
      .callWS({
        type: "wine_cellar/grow_container",
        cabinet_id: container.cabinetId,
        zone,
        add: needed,
        ...(kind === "box" ? { box_size: defaultBoxSize(needed) } : {}),
      })
      .then((result: any) => {
        if (session !== this._session) return;
        if (result?.error) throw new Error(String(result.error));
        // The card reloads the cabinets; updated() then retries _placeIn.
        this._pendingGrow = { container, session };
        this.dispatchEvent(
          new CustomEvent("cabinets-changed", { bubbles: true, composed: true })
        );
      })
      .catch((err: any) => {
        if (session !== this._session) return;
        this._pendingGrow = null;
        this._busy = false;
        this._busyLabel = "";
        this._error = `Could not make room (${err?.message || err}). Choose another location.`;
      });
  }

  private async _doAdd() {
    const session = this._session;
    this._busy = true;
    this._busyLabel = "Adding…";
    this._error = "";
    try {
      const slots = planSlots(this._wineData, this.cabinets, this.wines, this._quantity);
      if (slots.length < this._quantity) {
        this._error = `Room for ${slots.length} of the ${this._quantity} bottles. Choose another location.`;
        this._busy = false;
        this._busyLabel = "";
        return;
      }
      const addedIds: string[] = [];
      for (let i = 0; i < slots.length; i++) {
        if (session !== this._session) return;
        const result = await this.hass.callWS({
          type: "wine_cellar/add_wine",
          wine: { ...this._wineData, ...slots[i] },
        });
        if (result?.wine?.id) addedIds.push(result.wine.id);
      }
      if (session !== this._session) return;
      if (this._wineData.zone && addedIds.length) {
        await this.hass.callWS({
          type: "wine_cellar/reorder_zone",
          cabinet_id: this._wineData.cabinet_id,
          zone: this._wineData.zone,
          wine_ids: addedIds,
        });
      }
      if (session !== this._session) return;
      this.dispatchEvent(new CustomEvent("wine-added", { bubbles: true, composed: true }));
      this._close();
    } catch (err) {
      if (session !== this._session) return;
      console.error("Wine Cellar: failed to add wine", err);
      this._busy = false;
      this._busyLabel = "";
      this._error = "Failed to add wine.";
    }
  }

  // --- render ---------------------------------------------------------------

  private _spaceLine(s: { container: Container; usage: { full: boolean; free: number } }): string {
    const canGrow = this._canAutoGrow(s.container);
    if (s.usage.full) {
      return canGrow ? "Full — we'll make room automatically" : "Full — choose another location";
    }
    if (!Number.isFinite(s.usage.free)) return "Room";
    if (canGrow && this._quantity > s.usage.free) {
      const extra = this._quantity - s.usage.free;
      return `${s.usage.free} free — we'll make room for ${extra} more`;
    }
    return s.usage.free === 1 ? "1 free" : `${s.usage.free} free`;
  }

  private _renderPhotoStep() {
    if (!this.hasGemini) {
      return html`
        <div class="dialog-body">
          <div class="no-ai">
            <p>AI label reading is not available on this server. Add this bottle manually instead.</p>
            <div class="camera-actions">
              <button class="btn btn-outline" @click=${() => this._close()}>Cancel</button>
              <button class="btn btn-primary" @click=${() => this._openFull("details")}>
                Enter manually
              </button>
            </div>
          </div>
        </div>
      `;
    }
    if (this._labelLoading) {
      return html`
        <div class="dialog-body">
          <div class="label-loading">
            <span class="loading-spinner"></span>
            <div style="margin-top: 8px">Analyzing label with AI...</div>
          </div>
          ${this._error ? html`<div class="error-msg">${this._error}</div>` : nothing}
          <div class="camera-actions">
            <button class="btn btn-outline" @click=${() => this._close()}>Cancel</button>
          </div>
        </div>
      `;
    }
    if (this._showBackPrompt) {
      return html`
        <div class="dialog-body">
          <div style="text-align: center; padding: 12px 0">
            <div style="font-size: 2em; margin-bottom: 8px">✅</div>
            <div style="font-weight: 600">Front label captured</div>
            <p style="color: var(--wc-text-secondary); font-size: 0.9em; margin: 8px 0 12px">
              Add a photo of the back label too? It often has the vintage year (and sometimes a
              barcode).
            </p>
            <div class="camera-actions">
              <button
                class="btn btn-primary"
                @click=${() => {
                  this._showBackPrompt = false;
                  this._captureStage = "back";
                }}
              >
                📷 Add Back Photo
              </button>
              <button class="btn btn-outline" @click=${() => this._finishLabelScan()}>
                Skip, Use Front Only
              </button>
            </div>
          </div>
          ${this._error ? html`<div class="error-msg">${this._error}</div>` : nothing}
        </div>
      `;
    }
    return html`
      <div class="dialog-body">
        ${this._captureStage === "back"
          ? html`<div class="back-hint">Now photograph the back label</div>`
          : nothing}
        <label-camera .active=${true} @photo-captured=${this._onLabelPhotoCaptured}></label-camera>
        ${this._error
          ? html`
              <div class="error-msg">${this._error}</div>
              <div class="camera-actions">
                <button
                  class="btn btn-outline"
                  @click=${() => {
                    this._error = "";
                    this._labelLoading = false;
                    this._showBackPrompt = false;
                    this._captureStage = "front";
                    this._frontImageRaw = "";
                  }}
                >
                  Try again
                </button>
                <button class="btn btn-primary" @click=${() => this._openFull("details", this._error)}>
                  Enter manually
                </button>
              </div>
            `
          : nothing}
        <div class="camera-actions">
          <button class="btn btn-outline" @click=${() => this._close()}>Cancel</button>
        </div>
      </div>
    `;
  }

  private _renderReviewStep() {
    const top = suggestDestinations(this._wineData, this.wines, this.cabinets, 1)[0];
    const missingName = !this._wineData.name?.trim();
    return html`
      <div class="dialog-body">
        ${this._wineData.image_url
          ? html`<img class="review-thumb" src=${this._wineData.image_url} alt="" />`
          : nothing}
        <div class="form-group">
          <label>Name *</label>
          <input
            type="text"
            .value=${this._wineData.name || ""}
            @input=${(e: Event) =>
              (this._wineData = { ...this._wineData, name: (e.target as HTMLInputElement).value })}
          />
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>Winery</label>
            <input
              type="text"
              .value=${this._wineData.winery || ""}
              @input=${(e: Event) =>
                (this._wineData = { ...this._wineData, winery: (e.target as HTMLInputElement).value })}
            />
          </div>
          <div class="form-group">
            <label>Vintage</label>
            <input
              type="number"
              .value=${this._wineData.vintage?.toString() || ""}
              @input=${(e: Event) =>
                (this._wineData = {
                  ...this._wineData,
                  vintage: parseInt((e.target as HTMLInputElement).value, 10) || null,
                })}
            />
          </div>
        </div>
        <div class="form-group">
          <label>Type</label>
          <select
            @change=${(e: Event) =>
              (this._wineData = {
                ...this._wineData,
                type: (e.target as HTMLSelectElement).value as WineType,
              })}
          >
            ${(Object.entries(WINE_TYPE_LABELS) as [WineType, string][]).map(
              ([value, label]) => html`<option value=${value} ?selected=${(this._wineData.type || "red") === value}>
                ${label}
              </option>`
            )}
          </select>
        </div>
        <div class="qty-row">
          <span class="qty-label">Bottles</span>
          <div class="qty-stepper">
            <button
              class="qty-btn"
              @click=${() => this._setQuantity(this._quantity - 1)}
              ?disabled=${this._quantity <= 1}
            >
              −
            </button>
            <input
              class="qty-input"
              type="number"
              min="1"
              max="99"
              .value=${String(this._quantity)}
              @change=${(e: Event) => this._setQuantity(Number((e.target as HTMLInputElement).value))}
            />
            <button
              class="qty-btn"
              @click=${() => this._setQuantity(this._quantity + 1)}
              ?disabled=${this._quantity >= 99}
            >
              +
            </button>
          </div>
        </div>
      </div>

      <div class="review-actions">
        ${top
          ? html`
              <button
                class="suggest-hero-btn"
                @click=${() => this._placeIn(top.container)}
                ?disabled=${this._busy || missingName}
              >
                <span class="suggest-hero-where">Put in ${top.label}</span>
                ${top.reason ? html`<span class="suggest-hero-why">${top.reason}</span>` : nothing}
                <span class="suggest-hero-space">${this._spaceLine(top)}</span>
              </button>
            `
          : html`
              <div class="no-suggest">
                No bottles of this kind in the cellar yet — pick a location yourself.
              </div>
            `}
        ${this._error ? html`<div class="error-msg">${this._error}</div>` : nothing}

        <div class="dialog-footer">
          <button class="btn btn-outline" @click=${() => this._backToPhoto()}>← Photo</button>
          <button class="btn btn-outline" @click=${() => this._close()}>Cancel</button>
          <button
            class="btn btn-primary"
            ?disabled=${this._busy || missingName}
            @click=${() => this._openFull("location", this._error)}
          >
            Choose another location
          </button>
        </div>
      </div>
    `;
  }

  render() {
    if (!this.open) return nothing;
    return html`
      <div class="dialog-overlay" @click=${() => !this._busy && this._close()}>
        <div class="dialog" @click=${(e: Event) => e.stopPropagation()}>
          <div class="dialog-header">${this._step === "photo" ? "Add a bottle" : "Review & place"}</div>
          ${this._busy
            ? html`
                <div class="dialog-body">
                  <div class="label-loading">
                    <span class="loading-spinner"></span>
                    <div style="margin-top: 8px">${this._busyLabel}</div>
                  </div>
                </div>
              `
            : this._step === "photo"
              ? this._renderPhotoStep()
              : this._renderReviewStep()}
        </div>
      </div>
    `;
  }
}
