/*!
 * time-picker.js
 * Selecteur d'heure "cadran de montre" 24h, vanilla JS (aucune dependance).
 *
 * Usage :
 *   const picker = initTimePicker('#mon-conteneur', {
 *     hour: 8,
 *     minute: 0,
 *     name: 'heure_declenchement',   // cree un <input type="hidden"> dans le conteneur
 *     // -- ou, si le champ existe deja dans le formulaire PHP --
 *     // hiddenInput: '#heure_declenchement',
 *     onChange(value) { console.log(value.formatted); } // "08:00"
 *   });
 *
 *   picker.getValue(); // { hour: 8, minute: 0, formatted: '08:00' }
 *   picker.setValue(14, 30);
 *
 * Le conteneur cible doit etre un element vide (son contenu est remplace).
 * Plusieurs instances peuvent cohabiter sur la meme page (pas d'id partage).
 */
(function (global) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SIZE = 300;
  const CX = 150;
  const CY = 150;
  const R_OUTER = 118; // anneau exterieur : heures 1-12
  const R_INNER = 76;  // anneau interieur : heures 13-23 et 00
  const R_MINUTE = 118; // anneau unique des minutes
  const HUB_R = 4;
  const DEAD_ZONE_R = 14; // clic trop pres du centre : ignore

  const HOUR_OUTER_VALUES = Array.from({ length: 12 }, (_, i) => (i === 0 ? 12 : i));
  const HOUR_INNER_VALUES = Array.from({ length: 12 }, (_, i) => (i === 0 ? 0 : i + 12));
  const MINUTE_VALUES = Array.from({ length: 12 }, (_, i) => i * 5);

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function clampHour(h) {
    h = Math.round(Number(h));
    if (!Number.isFinite(h)) h = 0;
    return ((h % 24) + 24) % 24;
  }

  function clampMinute(m) {
    m = Math.round(Number(m));
    if (!Number.isFinite(m)) m = 0;
    return ((m % 60) + 60) % 60;
  }

  // Position (x, y) a `angleDeg` degres (0 = en haut, sens horaire) sur un
  // cercle de rayon `radius` centre sur le cadran.
  function polarDeg(angleDeg, radius) {
    const rad = (angleDeg * Math.PI) / 180;
    return {
      x: CX + radius * Math.sin(rad),
      y: CY - radius * Math.cos(rad),
    };
  }

  // Position (x, y) du point n° `index` (0-11, 0 = en haut, sens horaire)
  // sur un cercle de rayon `radius` centre sur le cadran.
  function polar(index, radius) {
    return polarDeg(index * 30, radius);
  }

  // Correspondance heure <-> (index sur le cadran 0-11, anneau) - inverse
  // exacte de la resolution par angle/distance faite au clic.
  function hourToPolarSpec(hour) {
    if (hour === 0) return { idx: 0, radius: R_INNER };
    if (hour === 12) return { idx: 0, radius: R_OUTER };
    if (hour >= 1 && hour <= 11) return { idx: hour, radius: R_OUTER };
    return { idx: hour - 12, radius: R_INNER }; // 13..23 -> 1..11
  }

  function svgEl(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const key in attrs) {
      if (Object.prototype.hasOwnProperty.call(attrs, key)) node.setAttribute(key, attrs[key]);
    }
    return node;
  }

  class TimePicker {
    constructor(container, options) {
      this.container = container;
      this.opts = Object.assign({ hour: 12, minute: 0, name: null, hiddenInput: null, onChange: null }, options || {});
      this.hour = clampHour(this.opts.hour);
      this.minute = clampMinute(this.opts.minute);
      this.screen = 'hour'; // 'hour' | 'minute'
      this._build();
      this._render();
      this._syncHiddenInput();
    }

    _build() {
      this.container.classList.add('tp-widget');
      this.container.innerHTML = '';

      // --- Lecture HH:MM (blocs cliquables) ---
      const readout = document.createElement('div');
      readout.className = 'tp-readout';

      this.hourBlock = document.createElement('button');
      this.hourBlock.type = 'button';
      this.hourBlock.className = 'tp-block tp-block-hour';
      this.hourBlock.setAttribute('aria-label', 'Choisir l\'heure');

      const sep = document.createElement('span');
      sep.className = 'tp-sep';
      sep.textContent = ':';
      sep.setAttribute('aria-hidden', 'true');

      this.minuteBlock = document.createElement('button');
      this.minuteBlock.type = 'button';
      this.minuteBlock.className = 'tp-block tp-block-minute';
      this.minuteBlock.setAttribute('aria-label', 'Choisir les minutes');

      readout.appendChild(this.hourBlock);
      readout.appendChild(sep);
      readout.appendChild(this.minuteBlock);

      this.hourBlock.addEventListener('click', () => {
        this.screen = 'hour';
        this._render();
      });
      this.minuteBlock.addEventListener('click', () => {
        this.screen = 'minute';
        this._render();
      });

      // --- Cadran SVG ---
      const wrap = document.createElement('div');
      wrap.className = 'tp-dial-wrap';

      this.svg = svgEl('svg', {
        class: 'tp-dial',
        viewBox: `0 0 ${SIZE} ${SIZE}`,
        role: 'img',
        'aria-label': "Cadran de selection de l'heure",
      });

      this.faceBg = svgEl('circle', { class: 'tp-face-bg', cx: CX, cy: CY, r: R_OUTER + 18 });
      this.hand = svgEl('line', { class: 'tp-hand', x1: CX, y1: CY, x2: CX, y2: CY - R_OUTER });
      this.selDot = svgEl('circle', { class: 'tp-sel-dot', cx: CX, cy: CY - R_OUTER, r: 14 });
      this.numsGroup = svgEl('g', { class: 'tp-nums' });
      this.hub = svgEl('circle', { class: 'tp-hub', cx: CX, cy: CY, r: HUB_R });

      this.svg.appendChild(this.faceBg);
      this.svg.appendChild(this.hand);
      this.svg.appendChild(this.selDot);
      this.svg.appendChild(this.numsGroup);
      this.svg.appendChild(this.hub);

      wrap.appendChild(this.svg);

      this.container.appendChild(readout);
      this.container.appendChild(wrap);

      // --- Champ hidden (existant ou cree) ---
      if (this.opts.hiddenInput) {
        this.hiddenInput = typeof this.opts.hiddenInput === 'string'
          ? document.querySelector(this.opts.hiddenInput)
          : this.opts.hiddenInput;
      } else if (this.opts.name) {
        this.hiddenInput = document.createElement('input');
        this.hiddenInput.type = 'hidden';
        this.hiddenInput.name = this.opts.name;
        this.container.appendChild(this.hiddenInput);
      }

      // --- Interactions pointeur (souris + tactile, un seul jeu d'evenements) ---
      this.svg.addEventListener('pointerdown', (e) => this._onPointerDown(e));
    }

    _onPointerDown(evt) {
      evt.preventDefault();
      const startedOnScreen = this.screen;
      this._resolvePointer(evt);

      const move = (e) => this._resolvePointer(e);
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        // Un clic/tap sur une heure bascule automatiquement vers les minutes.
        if (startedOnScreen === 'hour') {
          this.screen = 'minute';
          this._render();
        }
        this._syncHiddenInput();
        this._emitChange();
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    }

    // Traduit un clic n'importe ou sur le cadran en heure/minute la plus
    // proche : angle par rapport au centre pour la valeur, distance au
    // centre pour choisir l'anneau exterieur/interieur (mode heure).
    _resolvePointer(evt) {
      const rect = this.svg.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      const px = ((evt.clientX - rect.left) / rect.width) * SIZE;
      const py = ((evt.clientY - rect.top) / rect.height) * SIZE;
      const dx = px - CX;
      const dy = py - CY;
      const dist = Math.hypot(dx, dy);
      if (dist < DEAD_ZONE_R) return;

      let angleDeg = (Math.atan2(dx, -dy) * 180) / Math.PI;
      if (angleDeg < 0) angleDeg += 360;

      if (this.screen === 'hour') {
        const index = Math.round(angleDeg / 30) % 12;
        const midRadius = (R_OUTER + R_INNER) / 2;
        const outer = dist >= midRadius;
        this.hour = outer ? (index === 0 ? 12 : index) : (index === 0 ? 0 : index + 12);
      } else {
        // Anneau continu : chaque degre (360/60 = 6°) correspond a une
        // minute precise, pas seulement aux 12 graduations affichees.
        this.minute = Math.round(angleDeg / 6) % 60;
      }
      this._render();
    }

    _render() {
      this.hourBlock.textContent = pad2(this.hour);
      this.minuteBlock.textContent = pad2(this.minute);
      this.hourBlock.classList.toggle('active', this.screen === 'hour');
      this.minuteBlock.classList.toggle('active', this.screen === 'minute');

      this.numsGroup.innerHTML = '';

      let x, y;
      if (this.screen === 'hour') {
        this._renderRing(HOUR_OUTER_VALUES, R_OUTER, 'outer-hour');
        this._renderRing(HOUR_INNER_VALUES, R_INNER, 'inner-hour');
        const { idx, radius } = hourToPolarSpec(this.hour);
        ({ x, y } = polar(idx, radius));
      } else {
        this._renderRing(MINUTE_VALUES, R_MINUTE, 'minute');
        // Angle continu (6°/minute) : l'aiguille pointe exactement sur la
        // minute choisie, meme entre deux graduations affichees.
        ({ x, y } = polarDeg(this.minute * 6, R_MINUTE));
      }

      this.hand.setAttribute('x2', x.toFixed(2));
      this.hand.setAttribute('y2', y.toFixed(2));
      this.selDot.setAttribute('cx', x.toFixed(2));
      this.selDot.setAttribute('cy', y.toFixed(2));
    }

    _renderRing(values, radius, kind) {
      const current = this.screen === 'hour' ? this.hour : this.minute;
      values.forEach((val, index) => {
        const { x, y } = polar(index, radius);
        const selected = val === current;
        const text = svgEl('text', {
          class: `tp-num tp-num-${kind}${selected ? ' selected' : ''}`,
          x: x.toFixed(2),
          y: y.toFixed(2),
          'text-anchor': 'middle',
          'dominant-baseline': 'central',
        });
        text.textContent = kind === 'outer-hour' ? String(val) : pad2(val);
        this.numsGroup.appendChild(text);
      });
    }

    _syncHiddenInput() {
      if (this.hiddenInput) this.hiddenInput.value = this.getValue().formatted;
    }

    _emitChange() {
      const value = this.getValue();
      if (typeof this.opts.onChange === 'function') this.opts.onChange(value);
      this.container.dispatchEvent(new CustomEvent('timepicker:change', { detail: value, bubbles: true }));
    }

    getValue() {
      return { hour: this.hour, minute: this.minute, formatted: `${pad2(this.hour)}:${pad2(this.minute)}` };
    }

    setValue(hour, minute) {
      this.hour = clampHour(hour);
      this.minute = clampMinute(minute);
      this._render();
      this._syncHiddenInput();
      this._emitChange();
    }

    // Revient a l'ecran des heures (utile pour re-ouvrir un picker deja rempli).
    reset() {
      this.screen = 'hour';
      this._render();
    }
  }

  function initTimePicker(selector, options) {
    const container = typeof selector === 'string' ? document.querySelector(selector) : selector;
    if (!container) throw new Error(`initTimePicker: conteneur introuvable pour "${selector}"`);
    const instance = new TimePicker(container, options);
    container.__timePicker = instance;
    return instance;
  }

  global.initTimePicker = initTimePicker;
  global.TimePicker = TimePicker;
})(window);
