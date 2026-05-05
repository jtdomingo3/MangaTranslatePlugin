// ============================================================
// Manga Translate — Per-Image Translation with Hover Buttons
// Runs at document_start for earliest ad interception
// ============================================================

// ==========================================================
// PHASE 1: IMMEDIATE AD BLOCKING (runs at document_start)
// Must execute before the site's ad scripts load
// ==========================================================

(function earlyAdBlock() {
  'use strict';

  // ---- Block window.open completely ----
  const _origOpen = window.open;
  Object.defineProperty(window, 'open', {
    configurable: true,
    enumerable: true,
    get: function() {
      return function() {
        console.log('[MangaTranslate] Blocked window.open');
        return { focus(){}, close(){}, document: { write(){}, close(){} } };
      };
    },
    set: function() {
      // Prevent site scripts from restoring window.open
    }
  });

  // ---- Block ALL click-based navigations at the earliest possible moment ----
  // This fires in capture phase before ANY site script handlers
  const EVENTS_TO_BLOCK = ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'auxclick'];

  EVENTS_TO_BLOCK.forEach(eventType => {
    window.addEventListener(eventType, function(e) {
      if (eventType === 'click') {
        // Coordinate-based interceptor: if click falls within our button, intercept it!
        // This defeats invisible full-page ad overlays.
        const buttons = document.querySelectorAll('.manga-translate-btn');
        for (const btn of buttons) {
          const rect = btn.getBoundingClientRect();
          if (rect.width > 0 && e.clientX >= rect.left && e.clientX <= rect.right &&
              e.clientY >= rect.top && e.clientY <= rect.bottom) {
            
            e.stopImmediatePropagation();
            e.preventDefault();
            console.log('[MangaTranslate] Coordinate intercept: Triggering button, blocking ad.');
            btn.dispatchEvent(new CustomEvent('mt-click'));
            return;
          }
        }
      }

      // If clicking directly on our extension UI:
      const target = e.target;
      if (target && (
        target.closest('.manga-translate-btn') ||
        target.closest('.manga-translate-overlay') ||
        target.closest('#manga-translate-shield')
      )) {
        if (eventType !== 'click') {
          // Block mousedown/pointerdown from reaching ad scripts
          e.stopImmediatePropagation();
        }
        return;
      }

      // On manga sites: block ALL clicks that try to navigate/open popups
      if (eventType === 'click' && target) {
        const link = target.closest('a');
        if (link) {
          const href = link.href || '';
          // Block links that look like ad redirects (external, tracking, etc.)
          if (href.includes('click') || href.includes('redirect') ||
              href.includes('track') || href.includes('pop') ||
              href.includes('ad') || href === '#' || href === 'javascript:void(0)') {
            e.preventDefault();
            e.stopImmediatePropagation();
            console.log('[MangaTranslate] Blocked ad link:', href.substring(0, 60));
          }
        }
      }
    }, true); // capture phase = first!
  });

  // ---- Neutralize common ad techniques ----
  // Override location methods to prevent forced navigation
  const origAssign = window.location.assign;
  const origReplace = window.location.replace;

  // Monitor for ad overlays and remove them aggressively
  function removeAdOverlays() {
    // Remove full-page transparent overlays (common ad technique)
    document.querySelectorAll('a, div').forEach(el => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();

      // Detect full-page or near-full-page overlay elements
      if (rect.width > window.innerWidth * 0.8 &&
          rect.height > window.innerHeight * 0.8 &&
          style.position === 'fixed' &&
          !el.closest('.manga-translate-wrapper') &&
          !el.classList.contains('manga-translate-btn') &&
          !el.id?.startsWith('manga-translate')) {

        // Check if it's transparent/invisible (ad overlay)
        const opacity = parseFloat(style.opacity);
        const bg = style.backgroundColor;
        const isTransparent = opacity < 0.1 ||
          bg === 'transparent' ||
          bg === 'rgba(0, 0, 0, 0)' ||
          bg === '';

        if (isTransparent || el.tagName === 'A') {
          console.log('[MangaTranslate] Removed ad overlay:', el.tagName, el.className.substring(0, 30));
          el.remove();
        }
      }
    });

    // Remove all full-page <a> tags (these are ad click catchers)
    document.querySelectorAll('a[href]').forEach(a => {
      const rect = a.getBoundingClientRect();
      if (rect.width > window.innerWidth * 0.5 && rect.height > window.innerHeight * 0.5) {
        const href = a.href || '';
        if (!href.includes(window.location.hostname)) {
          console.log('[MangaTranslate] Removed full-page ad link');
          a.remove();
        }
      }
    });
  }

  // Run ad overlay removal repeatedly since ads inject dynamically
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      removeAdOverlays();
      setInterval(removeAdOverlays, 2000);
    });
  } else {
    removeAdOverlays();
    setInterval(removeAdOverlays, 2000);
  }
})();


// ==========================================================
// PHASE 2: EXTENSION UI (runs when DOM is ready)
// ==========================================================

// Listen for bulk translate from popup
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'TRANSLATE_PAGE') {
    console.log('[MangaTranslate] Bulk translate triggered from popup');
    translateAllDetectedImages();
  }
});

// ---- Image Detection ----

function isMangaImage(img) {
  const isInsideReader = img.closest('#readerarea') ||
                         img.closest('.readerarea') ||
                         img.closest('.reader-area') ||
                         img.closest('.wp-manga-chapter-img') ||
                         img.closest('.manga-reader') ||
                         img.closest('.comic-content') ||
                         img.closest('.vung-doc');

  const hasMangaSource = img.src && (img.src.includes('manga') || img.src.includes('chapter'));
  const isLarge = (img.width > 300 && img.height > 400) || (img.naturalWidth > 300);
  const hasLazySource = img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('ts-src');

  return isInsideReader || (isLarge && hasMangaSource) || hasLazySource;
}

/**
 * Remove inline event handlers from element and its ancestors.
 */
function stripInlineHandlers(element) {
  let el = element;
  while (el && el !== document.documentElement) {
    ['onclick', 'onmousedown', 'onmouseup', 'ontouchstart', 'onpointerdown'].forEach(attr => {
      if (el.hasAttribute && el.hasAttribute(attr)) el.removeAttribute(attr);
    });
    el.onclick = null;
    el.onmousedown = null;
    el.onmouseup = null;
    el = el.parentElement;
  }
}

/**
 * Scan page for manga images and attach translate buttons.
 */
function scanAndAttachButtons() {
  const allImages = Array.from(document.querySelectorAll('img'));
  let mangaImages = allImages.filter(isMangaImage);

  if (mangaImages.length === 0) {
    mangaImages = allImages.filter(i => i.width > 500 || i.naturalWidth > 500);
  }

  console.log(`[MangaTranslate] Detected ${mangaImages.length} manga images`);

  mangaImages.forEach(img => {
    if (img.dataset.mtAttached === 'true') return;
    img.dataset.mtAttached = 'true';
    attachTranslateButton(img);
  });
}

/**
 * Wrap image in positioning container and add a translate button.
 */
function attachTranslateButton(img) {
  const setup = () => {
    if (img.naturalWidth < 100) return;

    const wrapper = document.createElement('div');
    wrapper.className = 'manga-translate-wrapper';

    // Strip all inline ad handlers from image and its ancestors
    stripInlineHandlers(img);
    stripInlineHandlers(img.parentNode);

    img.parentNode.insertBefore(wrapper, img);
    wrapper.appendChild(img);
    stripInlineHandlers(wrapper);

    const btn = document.createElement('div');
    btn.className = 'manga-translate-btn';
    btn.setAttribute('data-mt-btn', 'true');
    btn.innerHTML = `
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <path d="m5 8 6 6"/>
        <path d="m4 14 6-6 2-3"/>
        <path d="M2 5h12"/>
        <path d="M7 2h1"/>
        <path d="m22 22-5-10-5 10"/>
        <path d="M14 18h6"/>
      </svg>
      <span>Translate</span>
    `;

    // ---- Click handler with maximum protection ----
    function triggerTranslation() {
      if (btn.classList.contains('loading')) return;

      console.log('[MangaTranslate] Translate button clicked for image');

      btn.classList.add('loading');
      btn.querySelector('span').textContent = 'Translating...';

      translateSingleImage(img, wrapper).finally(() => {
        btn.classList.remove('loading');
        btn.querySelector('span').textContent = 'Translate';
      });
    }

    // Handle custom event from our coordinate interceptor
    btn.addEventListener('mt-click', triggerTranslation);

    // Standard click handler (if ad overlay isn't present)
    btn.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      triggerTranslation();
    }, true);

    // Stop ad scripts from seeing mousedown/mouseup/pointerdown
    // but do NOT preventDefault — that kills the click event!
    btn.addEventListener('mousedown', function(e) {
      e.stopPropagation();
      e.stopImmediatePropagation();
    }, true);

    btn.addEventListener('mouseup', function(e) {
      e.stopPropagation();
      e.stopImmediatePropagation();
    }, true);

    btn.addEventListener('pointerdown', function(e) {
      e.stopPropagation();
      e.stopImmediatePropagation();
    }, true);

    wrapper.appendChild(btn);
  };

  if (img.complete && img.naturalWidth > 0) {
    setup();
  } else {
    img.addEventListener('load', setup, { once: true });
  }
}

// ---- Translation Logic ----

async function translateSingleImage(img, wrapper) {
  try {
    if (img.dataset.translated === 'true') {
      const overlays = wrapper.querySelectorAll('.manga-translate-overlay');
      const visible = overlays.length > 0 && overlays[0].style.display !== 'none';
      overlays.forEach(o => o.style.display = visible ? 'none' : 'flex');
      return;
    }

    const realSrc = img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('ts-src') || img.src;
    if (!realSrc || realSrc.startsWith('data:image')) {
      if (!img.getAttribute('data-src')) return;
    }

    if (!img.complete) {
      await new Promise(resolve => {
        img.onload = resolve;
        img.onerror = resolve;
      });
    }

    if (img.naturalWidth < 100) return;

    console.log(`[MangaTranslate] Processing image: ${realSrc.substring(0, 80)} (${img.naturalWidth}x${img.naturalHeight})`);

    const loader = createLoader();
    wrapper.appendChild(loader);

    const { groqKey } = await chrome.storage.local.get('groqKey');

    const result = await chrome.runtime.sendMessage({
      action: 'CALL_GEMINI',
      payload: {
        imageUrl: realSrc,
        apiKey: groqKey,
        base64: await getBase64FromImageUrl(realSrc)
      }
    });

    loader.remove();

    if (result.error) {
      console.error('[MangaTranslate] Translation error:', result.error);
      showImageError(wrapper, result.error);
      return;
    }

    img.dataset.translated = 'true';
    img.style.outline = '';
    img.style.outlineOffset = '';

    if (result.text_elements && result.text_elements.length > 0) {
      renderTranslations(img, result.text_elements, wrapper);
    } else {
      console.log('[MangaTranslate] No text elements found');
    }
  } catch (err) {
    console.error('[MangaTranslate] Failed to process image:', err);
  }
}

async function translateAllDetectedImages() {
  scanAndAttachButtons();

  const wrappers = document.querySelectorAll('.manga-translate-wrapper');
  for (const wrapper of wrappers) {
    const img = wrapper.querySelector('img');
    if (!img || img.dataset.translated === 'true') continue;

    const btn = wrapper.querySelector('.manga-translate-btn');
    if (btn) {
      btn.classList.add('loading');
      btn.querySelector('span').textContent = 'Translating...';
    }

    await translateSingleImage(img, wrapper);

    if (btn) {
      btn.classList.remove('loading');
      btn.querySelector('span').textContent = 'Translate';
    }
  }
}

// ---- Overlay Rendering ----

function renderTranslations(img, elements, wrapper) {
  console.log(`[MangaTranslate] Rendering ${elements.length} overlays`);

  elements.forEach(el => {
    if (!el.box_2d || el.box_2d.length < 4) return;

    const [xmin, ymin, xmax, ymax] = el.box_2d;
    const widthRaw = xmax - xmin;
    const heightRaw = ymax - ymin;

    if (widthRaw > 950 && heightRaw > 950) return;
    if (widthRaw < 5 || heightRaw < 5) return;
    if (heightRaw > 800 && widthRaw < 100) return;

    const overlay = document.createElement('div');
    overlay.className = 'manga-translate-overlay';
    
    // Store normalized coordinates for resize events
    overlay.dataset.xmin = xmin;
    overlay.dataset.ymin = ymin;
    overlay.dataset.widthRaw = widthRaw;
    overlay.dataset.heightRaw = heightRaw;
    overlay.title = `Original: ${el.japanese_text}`;

    const textSpan = document.createElement('span');
    textSpan.textContent = el.english_translation;
    overlay.appendChild(textSpan);
    
    wrapper.appendChild(overlay);

    // Initial position
    updateOverlayPosition(overlay, img);
  });

  // Attach ResizeObserver to keep overlays perfectly aligned during window resizes or dynamic layout shifts
  if (!img._mtResizeObserver) {
    const observer = new ResizeObserver(() => {
      const overlays = wrapper.querySelectorAll('.manga-translate-overlay');
      overlays.forEach(overlay => updateOverlayPosition(overlay, img));
    });
    observer.observe(img);
    img._mtResizeObserver = observer;
  }
}

function getRenderedImageRect(img) {
  const { clientWidth, clientHeight, naturalWidth, naturalHeight } = img;
  const style = window.getComputedStyle(img);
  const objectFit = style.objectFit;

  let actualWidth = clientWidth;
  let actualHeight = clientHeight;
  let offsetX = 0;
  let offsetY = 0;

  // Handle CSS object-fit letterboxing
  if ((objectFit === 'contain' || objectFit === 'scale-down') && naturalWidth && naturalHeight) {
    const imgRatio = naturalWidth / naturalHeight;
    const containerRatio = clientWidth / clientHeight;

    if (containerRatio > imgRatio) {
      // Constrained by height, horizontal letterboxing
      actualHeight = clientHeight;
      actualWidth = clientHeight * imgRatio;
      offsetX = (clientWidth - actualWidth) / 2;
    } else {
      // Constrained by width, vertical letterboxing
      actualWidth = clientWidth;
      actualHeight = clientWidth / imgRatio;
      offsetY = (clientHeight - actualHeight) / 2;
    }
  }

  // Handle CSS padding inside the element
  const paddingLeft = parseFloat(style.paddingLeft) || 0;
  const paddingTop = parseFloat(style.paddingTop) || 0;

  return {
    width: actualWidth,
    height: actualHeight,
    left: offsetX + paddingLeft,
    top: offsetY + paddingTop
  };
}

function updateOverlayPosition(overlay, img) {
  const xmin = parseFloat(overlay.dataset.xmin);
  const ymin = parseFloat(overlay.dataset.ymin);
  const widthRaw = parseFloat(overlay.dataset.widthRaw);
  const heightRaw = parseFloat(overlay.dataset.heightRaw);

  const rect = getRenderedImageRect(img);

  // Position relative to wrapper.
  // img.offsetTop handles margin/position shifts of the image within the wrapper.
  // rect.top handles internal letterboxing from object-fit and padding.
  const pxTop = img.offsetTop + rect.top + (ymin / 1000) * rect.height;
  const pxLeft = img.offsetLeft + rect.left + (xmin / 1000) * rect.width;
  const pxWidth = (widthRaw / 1000) * rect.width;
  const pxHeight = (heightRaw / 1000) * rect.height;

  overlay.style.top = `${pxTop}px`;
  overlay.style.left = `${pxLeft}px`;
  overlay.style.width = `${pxWidth}px`;
  overlay.style.height = `${pxHeight}px`;

  const textSpan = overlay.querySelector('span');
  if (textSpan) {
    adjustFontSize(textSpan, pxWidth, pxHeight);
  }
}

function adjustFontSize(span, maxWidth, maxHeight) {
  let size = 20;
  span.style.fontSize = `${size}px`;
  while ((span.scrollHeight > maxHeight || span.scrollWidth > maxWidth) && size > 6) {
    size -= 1;
    span.style.fontSize = `${size}px`;
  }
}

// ---- UI Helpers ----

function createLoader() {
  const div = document.createElement('div');
  div.className = 'manga-translate-loader';
  div.textContent = 'Translating...';
  return div;
}

function showImageError(wrapper, errorMsg) {
  const errorDiv = document.createElement('div');
  errorDiv.className = 'manga-translate-error';
  errorDiv.textContent = '⚠ Translation failed';
  errorDiv.title = errorMsg;
  wrapper.appendChild(errorDiv);
  setTimeout(() => errorDiv.remove(), 6000);
}

// ---- Utilities ----

async function getBase64FromImageUrl(url) {
  try {
    const response = await fetch(url);
    const blob = await response.blob();
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.readAsDataURL(blob);
    });
  } catch (e) {
    console.warn('[MangaTranslate] Content fetch failed, using background fetch:', e);
    return null;
  }
}

// ---- Initialization (waits for DOM) ----

function init() {
  scanAndAttachButtons();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

// Also run after full load (for lazy-loaded images)
window.addEventListener('load', () => {
  setTimeout(scanAndAttachButtons, 2000);
});

// Watch for dynamically added images
const observer = new MutationObserver((mutations) => {
  let hasNewImages = false;
  for (const mutation of mutations) {
    for (const node of mutation.addedNodes) {
      if (node.nodeName === 'IMG' || (node.querySelectorAll && node.querySelectorAll('img').length > 0)) {
        hasNewImages = true;
        break;
      }
    }
    if (hasNewImages) break;
  }
  if (hasNewImages) {
    clearTimeout(observer._debounce);
    observer._debounce = setTimeout(() => scanAndAttachButtons(), 1500);
  }
});

// Start observing once DOM exists
if (document.body) {
  observer.observe(document.body, { childList: true, subtree: true });
} else {
  document.addEventListener('DOMContentLoaded', () => {
    observer.observe(document.body, { childList: true, subtree: true });
  });
}
