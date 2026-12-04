// State management — set from server, see `/api/config`
let rootPath = '';

let currentPath = null;
let currentSearchQuery = null;
let itemToDelete = null;
let pendingThumbnailRefreshPath = null;

/** Longest edge for /api/thumbnail (~2× grid cell at 2× DPR, with hover zoom). */
const THUMBNAIL_API_SIZE = 512;
let staleHoverCleanup = null;
let staleHoverTimeoutId = null;

// DOM Elements
const foldersList = document.getElementById('foldersList');
const imagesList = document.getElementById('imagesList');
const breadcrumbPath = document.getElementById('breadcrumbPath');
const deleteModal = document.getElementById('deleteModal');
const confirmDeleteBtn = document.getElementById('confirmDelete');
const cancelDeleteBtn = document.getElementById('cancelDelete');
const deleteMessage = document.getElementById('deleteMessage');
const revealCurrentFolderBtn = document.getElementById('revealCurrentFolderBtn');
const trashCurrentFolderBtn = document.getElementById('trashCurrentFolderBtn');
const searchForm = document.getElementById('searchForm');
const searchInput = document.getElementById('searchInput');
const clearSearchBtn = document.getElementById('clearSearchBtn');
const mainContent = document.getElementById('mainContent');
const imageViewer = document.getElementById('imageViewer');
const imageViewerImg = document.getElementById('imageViewerImg');

let imageViewerPreviousTitle = '';
let imageViewerOpen = false;
let imageViewerZoomed = false;
/** True when openImageViewer pushed a history entry so Back can close the viewer. */
let imageViewerHistoryPushed = false;
/** Skip the next popstate reload when Esc/backdrop close calls history.back(). */
let imageViewerIgnoreNextPopstate = false;
/** @type {{path: string, name: string}[]} */
let currentImages = [];
let imageViewerIndex = -1;
/**
 * After loadContent renders, scroll here when set (Back restore or intentional top).
 * `undefined` means leave the current window scroll alone.
 */
let pendingScrollRestore = undefined;

// Initialize
document.addEventListener('DOMContentLoaded', async () => {
    // SPA navigation handles scroll explicitly via history.state.scrollY.
    if ('scrollRestoration' in history) {
        history.scrollRestoration = 'manual';
    }
    await fetchRootPathFromServer();
    applyStateFromUrl();
    syncSearchUiFromState();
    loadContent();
    setupEventListeners();
});

async function fetchRootPathFromServer() {
    try {
        const response = await fetch('/api/config');
        if (!response.ok) throw new Error('config request failed');
        const data = await response.json();
        if (typeof data.rootPath === 'string' && data.rootPath.length > 0) {
            rootPath = data.rootPath;
        }
    } catch (e) {
        console.error('Could not load /api/config:', e);
    }
}

function setupEventListeners() {
    confirmDeleteBtn.addEventListener('click', deleteItem);
    cancelDeleteBtn.addEventListener('click', closeDeleteModal);
    deleteModal.addEventListener('click', (e) => {
        if (e.target === deleteModal) closeDeleteModal();
    });

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            onReturnToPhotoBrowser();
        }
    });

    // Some browsers/apps do not always emit visibility or focus in a consistent order.
    window.addEventListener('focus', onReturnToPhotoBrowser);

    window.addEventListener('popstate', () => {
        // Esc/backdrop close used history.back() only to drop the viewer entry.
        if (imageViewerIgnoreNextPopstate) {
            imageViewerIgnoreNextPopstate = false;
            return;
        }

        const imageParam = new URLSearchParams(window.location.search).get('image');

        // Forward (or Back into a viewer URL): reopen the image at this history entry.
        if (imageParam) {
            const nameFromState = history.state && history.state.imageName;
            const nameFromList = currentImages.find((image) => image.path === imageParam)?.name;
            const fallbackName = imageParam.split('/').filter(Boolean).pop() || imageParam;
            openImageViewerFromHistory(imageParam, nameFromState || nameFromList || fallbackName);
            return;
        }

        // Back from a viewer URL to the listing URL: close overlay only.
        if (imageViewerOpen) {
            closeImageViewer({ fromPopstate: true });
            return;
        }

        const savedScrollY = history.state && typeof history.state.scrollY === 'number'
            ? history.state.scrollY
            : 0;
        pendingScrollRestore = savedScrollY;
        applyStateFromUrl();
        syncSearchUiFromState();
        loadContent();
    });

    searchForm.addEventListener('submit', (e) => {
        e.preventDefault();
        performSearch(searchInput.value);
    });

    clearSearchBtn.addEventListener('click', clearSearch);

    revealCurrentFolderBtn.addEventListener('click', revealCurrentFolder);
    trashCurrentFolderBtn.addEventListener('click', confirmTrashCurrentFolder);

    document.addEventListener('keydown', (e) => {
        if (!imageViewerOpen) return;
        if (e.key === 'Escape') {
            e.preventDefault();
            closeImageViewer();
            return;
        }
        if (e.key === 'ArrowLeft') {
            e.preventDefault();
            navigateImageViewer(-1);
            return;
        }
        if (e.key === 'ArrowRight') {
            e.preventDefault();
            navigateImageViewer(1);
        }
    });

    imageViewer.addEventListener('click', (e) => {
        // Click outside the image (black area) closes, like dismissing an overlay.
        if (e.target === imageViewer) closeImageViewer();
    });

    imageViewerImg.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleImageViewerZoom(e);
    });

    imageViewerImg.addEventListener('load', () => {
        updateImageViewerCursor();
    });
}

function onReturnToPhotoBrowser() {
    clearStaleHoverOverlays();
    refreshPendingThumbnail();
}

function clearStaleHoverOverlays() {
    if (staleHoverTimeoutId != null) {
        clearTimeout(staleHoverTimeoutId);
        staleHoverTimeoutId = null;
    }
    if (typeof staleHoverCleanup === 'function') {
        staleHoverCleanup();
        staleHoverCleanup = null;
    }

    document.body.classList.add('clear-stale-hover');

    const ae = document.activeElement;
    if (ae && ae !== document.body && typeof ae.blur === 'function') {
        ae.blur();
    }

    const finish = () => {
        document.body.classList.remove('clear-stale-hover');
        staleHoverCleanup = null;
        if (staleHoverTimeoutId != null) {
            clearTimeout(staleHoverTimeoutId);
            staleHoverTimeoutId = null;
        }
    };

    const onPointer = () => {
        document.removeEventListener('mousemove', onPointer);
        document.removeEventListener('pointerdown', onPointer, true);
        document.removeEventListener('touchstart', onPointer, true);
        finish();
    };

    document.addEventListener('mousemove', onPointer, { once: true });
    document.addEventListener('pointerdown', onPointer, { once: true, capture: true });
    document.addEventListener('touchstart', onPointer, { once: true, capture: true });

    staleHoverCleanup = () => {
        document.removeEventListener('mousemove', onPointer);
        document.removeEventListener('pointerdown', onPointer, true);
        document.removeEventListener('touchstart', onPointer, true);
        finish();
    };

    staleHoverTimeoutId = setTimeout(finish, 5000);
}

/** Persist current scroll on the active history entry before pushing a new one. */
function saveScrollToCurrentHistory() {
    const prev = history.state && typeof history.state === 'object' ? history.state : {};
    history.replaceState({ ...prev, scrollY: window.scrollY }, '', window.location.href);
}

function restoreScrollPosition(scrollY) {
    const y = Math.max(0, Number(scrollY) || 0);
    const apply = () => window.scrollTo(0, y);
    apply();
    // Folder covers/images can change layout after the first paint.
    requestAnimationFrame(() => {
        apply();
        requestAnimationFrame(apply);
    });
}

async function loadContent() {
    foldersList.innerHTML = '<div class="loading">Loading folders...</div>';
    if (!currentSearchQuery) {
        imagesList.innerHTML = '<div class="loading">Loading images...</div>';
    }

    try {
        if (currentSearchQuery) {
            await loadSearchContent();
        } else {
            await loadFolderContent();
        }
    } catch (error) {
        console.error('Error loading content:', error);
        foldersList.innerHTML = '<div class="empty-message">Error loading folders</div>';
        imagesList.innerHTML = '<div class="empty-message">Error loading images</div>';
        updateSearchResultsUi(false);
    }

    if (pendingScrollRestore !== undefined) {
        const y = pendingScrollRestore;
        pendingScrollRestore = undefined;
        restoreScrollPosition(y);
    }
}

async function loadFolderContent() {
    if (!currentPath) {
        currentPath = rootPath;
    }
    let pathToLoad = currentPath;
    let response;

    while (true) {
        response = await fetch(`/api/files?dir=${encodeURIComponent(pathToLoad)}`);
        if (response.ok) break;

        if (response.status !== 404) {
            throw new Error('Failed to load content');
        }

        if (pathsEqual(pathToLoad, rootPath)) {
            throw new Error('Directory not found');
        }

        pathToLoad = getParentPath(pathToLoad);
    }

    if (!pathsEqual(pathToLoad, currentPath)) {
        currentPath = pathToLoad;
        const prev = history.state && typeof history.state === 'object' ? history.state : {};
        history.replaceState({ ...prev }, '', urlForState({ path: currentPath }));
    }

    const data = await response.json();
    updateSearchResultsUi(false);
    updateBreadcrumb();
    updateFolderToolbar();
    renderFolders(data.folders);
    renderImages(data.images);
}

async function loadSearchContent() {
    const response = await fetch(`/api/search?q=${encodeURIComponent(currentSearchQuery)}`);
    if (!response.ok) {
        throw new Error('Search failed');
    }

    const data = await response.json();
    updateSearchResultsUi(true);
    updateBreadcrumb();
    updateFolderToolbar();
    renderFolders(data.folders);

    // Search never shows images; clear so hidden thumbnails do not keep loading,
    // and so folder view can restore via renderImages without leftover grid state.
    imagesList.innerHTML = '';
    const imagesSection = document.querySelector('.images-section');
    if (imagesSection) imagesSection.style.display = 'none';

    if (data.folders.length === 0) {
        const foldersSection = document.querySelector('.folders-section');
        if (foldersSection) foldersSection.style.display = 'block';
        foldersList.innerHTML = '<div class="empty-message">No matching folders</div>';
    }
}

function performSearch(query) {
    const trimmed = String(query).trim();
    if (!trimmed) return;

    saveScrollToCurrentHistory();
    currentSearchQuery = trimmed;
    syncSearchUiFromState();
    history.pushState({ scrollY: 0 }, '', urlForState({ search: trimmed }));
    pendingScrollRestore = 0;
    loadContent();
}

function clearSearch() {
    saveScrollToCurrentHistory();
    currentSearchQuery = null;
    syncSearchUiFromState();

    if (!currentPath) {
        currentPath = rootPath;
    }

    history.pushState({ scrollY: 0 }, '', urlForState({ path: currentPath }));
    pendingScrollRestore = 0;
    loadContent();
}

function syncSearchUiFromState() {
    searchInput.value = currentSearchQuery || '';
    clearSearchBtn.hidden = !currentSearchQuery;
}

function updateSearchResultsUi(isSearch) {
    mainContent.classList.toggle('is-search-results', isSearch);
}

function isSubpath(prefix, path) {
    const cleanPrefix = prefix.replace(/\/+$/, '');
    const cleanPath = path.replace(/\/+$/, '');
  
    if (cleanPath === cleanPrefix)
        return true;
    else
        return cleanPath.startsWith(cleanPrefix + '/');
}

function pathsEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const na = a.replace(/\/+$/, '') || '/';
    const nb = b.replace(/\/+$/, '') || '/';
    return na === nb;
}

function urlForState({ path, search, image } = {}) {
    const pathname = window.location.pathname || '/';
    const params = new URLSearchParams();

    if (search) {
        params.set('search', search);
    } else if (path && !pathsEqual(path, rootPath)) {
        params.set('dir', path);
    }

    if (image) {
        params.set('image', image);
    }

    const qs = params.toString();
    return qs ? `${pathname}?${qs}` : pathname;
}

/** Listing URL plus `image=` so viewer history entries are distinct and Forward can restore. */
function viewerHistoryUrl(imagePath) {
    return urlForState({
        path: currentPath || rootPath,
        search: currentSearchQuery || undefined,
        image: imagePath
    });
}

function urlForPath(p) {
    return urlForState({ path: p });
}

function applyStateFromUrl() {
    const params = new URLSearchParams(window.location.search);
    const search = params.get('search');
    const dir = params.get('dir');

    currentSearchQuery = search || null;
    currentPath = dir ? dir : null;
}

function updateBreadcrumb() {
    if (currentSearchQuery) {
        const rootLabel = rootPath.split('/').filter(Boolean).pop() || 'Home';
        breadcrumbPath.innerHTML = `
            <button class="breadcrumb-btn" onclick="clearSearch()">${escapeHtml(rootLabel)}</button>
            <span class="breadcrumb-search-label"> / Search results: "${escapeHtml(currentSearchQuery)}"</span>
        `;
        return;
    }

    const currentPathWithoutRoot = isSubpath(rootPath, currentPath) ?
        currentPath.slice(rootPath.length) : currentPath;
    const parts = [rootPath, ...currentPathWithoutRoot.split("/").filter(p => p)];
    const buttons = parts.map((part, index) => {
        const path = parts.slice(0, index + 1).join('/');
        return `<button class="breadcrumb-btn" onclick="navigateTo('${escapeForInlineHandlerArg(path)}')">${escapeHtml(part)}</button>`;
    }).join(' / ');

    breadcrumbPath.innerHTML = buttons ? buttons : '';
}

function isAtRoot() {
    if (!currentPath) return true;
    return pathsEqual(currentPath, rootPath);
}

function getCurrentFolderRelativePath() {
    if (isSubpath(rootPath, currentPath)) {
        return currentPath.slice(rootPath.length).replace(/^\/+/, '');
    }
    return String(currentPath).replace(/^\/+/, '');
}

function getCurrentFolderName() {
    const pathStr = currentPath || rootPath;
    const parts = pathStr.split('/').filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : 'folder';
}

function getParentPath(pathStr = currentPath) {
    if (!pathStr || pathsEqual(pathStr, rootPath)) return rootPath;

    if (isSubpath(rootPath, pathStr)) {
        const normalized = pathStr.replace(/\/+$/, '');
        if (pathsEqual(normalized, rootPath)) return rootPath;
        const lastSlash = normalized.lastIndexOf('/');
        if (lastSlash <= rootPath.length) return rootPath;
        return normalized.slice(0, lastSlash);
    }

    const parts = String(pathStr).split('/').filter(Boolean);
    parts.pop();
    return parts.length === 0 ? rootPath : parts.join('/');
}

function updateFolderToolbar() {
    if (currentSearchQuery) {
        revealCurrentFolderBtn.hidden = true;
        trashCurrentFolderBtn.hidden = true;
        return;
    }

    const atRoot = isAtRoot();
    revealCurrentFolderBtn.hidden = atRoot;
    trashCurrentFolderBtn.hidden = atRoot;
    if (!atRoot) {
        const folderName = getCurrentFolderName();
        revealCurrentFolderBtn.title = `Reveal "${folderName}" in file manager`;
        trashCurrentFolderBtn.title = `Move "${folderName}" to the Trash`;
    }
}

function revealCurrentFolder() {
    if (isAtRoot()) return;
    revealInFileManager(getCurrentFolderRelativePath(), true);
}

function confirmTrashCurrentFolder() {
    if (isAtRoot()) return;

    const folderName = getCurrentFolderName();
    itemToDelete = {
        path: getCurrentFolderRelativePath(),
        isFolder: true,
        navigateUpAfter: true
    };
    deleteMessage.textContent = `Move the folder "${folderName}" and all its contents to the Trash? You can restore it from your system trash.`;
    deleteModal.classList.add('show');
}

function navigateTo(path) {
    console.log('Navigating to:', path);
    saveScrollToCurrentHistory();
    currentPath = path;
    currentSearchQuery = null;
    syncSearchUiFromState();
    history.pushState({ scrollY: 0 }, '', urlForPath(path));
    pendingScrollRestore = 0;
    loadContent();
}

function renderFolders(folders) {
    const foldersSection = document.querySelector('.folders-section');

    if (folders.length === 0) {
        foldersList.innerHTML = '';
        if (foldersSection) {
            foldersSection.style.display = 'none';
        }
    }
    else {
        if (foldersSection) {
            foldersSection.style.display = 'block';
        }

        foldersList.innerHTML = folders.map(folder => {
            const hasCover = Boolean(folder.coverImage);
            const actionsHtml = `
                <div class="folder-delete-overlay item-actions">
                    <button class="btn btn-secondary btn-small" onclick="event.stopPropagation(); revealInFileManager('${escapeForInlineHandlerArg(folder.path)}', true)">Reveal</button>
                    <button class="btn btn-danger btn-small" onclick="event.stopPropagation(); confirmDeleteFolder('${escapeForInlineHandlerArg(folder.path)}', '${escapeForInlineHandlerArg(folder.name)}')">Trash</button>
                </div>`;
            const iconHtml = hasCover
                ? `<div class="folder-cover-slot">
                        <div class="folder-cover-frame">
                            <img class="folder-cover"
                                src="/api/thumbnail?path=${encodeURIComponent(folder.coverImage)}&size=${THUMBNAIL_API_SIZE}&fit=inside"
                                alt=""
                                draggable="false"
                                loading="lazy"
                                decoding="async"
                                onload="handleFolderCoverLoad(this)"
                                onerror="handleFolderCoverError(this)">
                        </div>
                        ${actionsHtml}
                    </div>`
                : `<div class="icon">📁</div>`;

            return `
            <div class="folder-item${hasCover ? ' has-cover' : ''}" tabindex="0" onclick="navigateTo('${escapeForInlineHandlerArg(folder.path)}')">
                ${iconHtml}
                <div class="name" title="${escapeHtml(folder.name)}">${escapeHtml(folder.name)}</div>
                ${hasCover ? '' : actionsHtml}
            </div>
        `;
        }).join('');

        requestAnimationFrame(() => {
            const covers = foldersList.querySelectorAll('.folder-cover');
            covers.forEach((img) => {
                if (img.complete && img.naturalWidth > 0) {
                    handleFolderCoverLoad(img);
                }
            });
        });
    }
}

function renderImages(images) {
    const imagesSection = document.querySelector('.images-section');
    currentImages = Array.isArray(images)
        ? images.map((image) => ({ path: image.path, name: image.name }))
        : [];

    if (images.length === 0) {
        imagesList.innerHTML = '';
        if (imagesSection) {
            imagesSection.style.display = 'none';
        }
    }
    else {
        if (imagesSection) {
            imagesSection.style.display = 'block';
        }

        imagesList.innerHTML = images.map(image => `
            <div class="image-item is-loading" tabindex="0">
                <div class="image-thumb-frame">
                    <img class="image-thumbnail"
                        src="/api/thumbnail?path=${encodeURIComponent(image.path)}&size=${THUMBNAIL_API_SIZE}&fit=inside"
                        data-image-path="${escapeHtml(image.path)}"
                        alt="${escapeHtml(image.name)}"
                        onclick="openImageViewer('${escapeForInlineHandlerArg(image.path)}', '${escapeForInlineHandlerArg(image.name)}', event)"
                        loading="lazy"
                        decoding="async"
                        onload="handleThumbnailLoad(this)"
                        onerror="handleThumbnailError(this)">
                </div>
                <div class="image-delete-overlay item-actions">
                    <button class="btn btn-secondary btn-small"
                        onclick="event.stopPropagation(); revealInFileManager('${escapeForInlineHandlerArg(image.path)}', false)">
                        Reveal
                    </button>
                    <button class="btn btn-danger btn-small"
                        onclick="event.stopPropagation(); confirmDeleteImage('${escapeForInlineHandlerArg(image.path)}', '${escapeForInlineHandlerArg(image.name)}')">
                        Trash
                    </button>
                </div>
            </div>
        `).join('');

        // Some browsers won't fire `onload` reliably for already-cached images after DOM updates.
        // Also, `onload` can happen before decode/rasterization is finished, so we re-check.
        requestAnimationFrame(() => {
            const thumbs = imagesList.querySelectorAll('.image-thumbnail');
            thumbs.forEach((img) => {
                if (img.complete && img.naturalWidth > 0) {
                    handleThumbnailLoad(img);
                }
            });
        });
    }
}

function handleThumbnailLoad(imgEl) {
    const container = imgEl?.closest?.('.image-item');
    if (!container) return;

    applyThumbAspect(container, imgEl);

    // Keep placeholder visible until decoding is done to avoid white flashes.
    const finish = () => container.classList.remove('is-loading');
    if (typeof imgEl.decode === 'function') {
        imgEl.decode().then(finish).catch(finish);
    } else {
        finish();
    }
}

function applyThumbAspect(container, imgEl) {
    if (!container || !imgEl) return;

    const w = imgEl.naturalWidth;
    const h = imgEl.naturalHeight;
    if (w > 0 && h > 0) {
        container.style.setProperty('--thumb-ar', String(w / h));
        if (w < h) {
            container.dataset.thumbOrientation = 'portrait';
        } else if (w > h) {
            container.dataset.thumbOrientation = 'landscape';
        } else {
            container.dataset.thumbOrientation = 'square';
        }
    }
}

function handleFolderCoverLoad(imgEl) {
    const container = imgEl?.closest?.('.folder-item');
    applyThumbAspect(container, imgEl);
}

function handleFolderCoverError(imgEl) {
    const folderItem = imgEl?.closest?.('.folder-item');
    const slot = imgEl?.closest?.('.folder-cover-slot');
    const overlay = slot?.querySelector?.('.folder-delete-overlay');
    const icon = document.createElement('div');
    icon.className = 'icon';
    icon.textContent = '📁';
    if (slot) {
        // Keep actions on the folder card after falling back to the emoji icon.
        if (overlay && folderItem) folderItem.appendChild(overlay);
        slot.replaceWith(icon);
    } else {
        imgEl.replaceWith(icon);
    }
    if (folderItem) {
        folderItem.classList.remove('has-cover');
        folderItem.style.removeProperty('--thumb-ar');
        delete folderItem.dataset.thumbOrientation;
    }
}

function handleThumbnailError(imgEl) {
    // Keep a non-empty thumbnail slot, even if the preview fails.
    imgEl.src = 'data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22%20width=%22200%22%20height=%22200%22%3E%3Cdefs%3E%3ClinearGradient%20id=%22g%22%20x1=%220%22%20x2=%221%22%3E%3Cstop%20offset=%220%25%22%20stop-color=%22%23f3f4f6%22/%3E%3Cstop%20offset=%22100%25%22%20stop-color=%22%23e5e7eb%22/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect%20fill=%22url(%23g)%22%20width=%22200%22%20height=%22200%22/%3E%3Ctext%20x=%2250%25%22%20y=%2250%25%22%20text-anchor=%22middle%22%20dy=%22.35em%22%20font-family=%22system-ui,-apple-system,BlinkMacSystemFont,Segoe%20UI,Roboto%22%20font-size=%2216%22%20fill=%22%239ca3af%22%3EPreview%20unavailable%3C/text%3E%3C/svg%3E';
    const container = imgEl?.closest?.('.image-item');
    if (container) {
        container.style.setProperty('--thumb-ar', '1');
        container.dataset.thumbOrientation = 'square';
        container.classList.remove('is-loading');
    }
}

function imageViewerCanZoom() {
    const img = imageViewerImg;
    if (!img.naturalWidth || !img.naturalHeight) return false;
    return img.naturalWidth > window.innerWidth || img.naturalHeight > window.innerHeight;
}

function updateImageViewerCursor() {
    if (!imageViewerOpen || !imageViewerImg.naturalWidth) {
        imageViewerImg.style.cursor = 'default';
        return;
    }
    if (!imageViewerCanZoom()) {
        imageViewerImg.style.cursor = 'default';
        return;
    }
    imageViewerImg.style.cursor = imageViewerZoomed ? 'zoom-out' : 'zoom-in';
}

function setImageViewerZoomed(zoomed) {
    imageViewerZoomed = zoomed;
    imageViewer.classList.toggle('is-zoomed', zoomed);
    if (!zoomed) {
        imageViewer.scrollLeft = 0;
        imageViewer.scrollTop = 0;
    }
    updateImageViewerCursor();
}

function toggleImageViewerZoom(e) {
    if (!imageViewerCanZoom() && !imageViewerZoomed) return;

    if (imageViewerZoomed) {
        setImageViewerZoomed(false);
        return;
    }

    const img = imageViewerImg;
    const rect = img.getBoundingClientRect();
    const xRatio = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
    const yRatio = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;

    setImageViewerZoomed(true);

    // Keep the clicked point under the cursor after switching to natural size.
    requestAnimationFrame(() => {
        const naturalW = img.naturalWidth;
        const naturalH = img.naturalHeight;
        imageViewer.scrollLeft = Math.max(0, xRatio * naturalW - e.clientX);
        imageViewer.scrollTop = Math.max(0, yRatio * naturalH - e.clientY);
    });
}

function showImageInViewer(imagePath, imageName) {
    const imageUrl = `/api/image?path=${encodeURIComponent(imagePath)}`;
    setImageViewerZoomed(false);
    imageViewerImg.src = imageUrl;
    imageViewerImg.alt = imageName || '';
    document.title = imageName || imageViewerPreviousTitle || document.title;
    if (imageViewerImg.complete && imageViewerImg.naturalWidth) {
        updateImageViewerCursor();
    }
}

function syncImageViewerIndex(imagePath, imageName) {
    const index = currentImages.findIndex((image) => image.path === imagePath);
    if (index >= 0) {
        imageViewerIndex = index;
        return;
    }
    currentImages = [{ path: imagePath, name: imageName || '' }];
    imageViewerIndex = 0;
}

function activateImageViewerShell() {
    if (imageViewerOpen) return;
    imageViewerPreviousTitle = document.title;
    imageViewerHistoryPushed = true;
    imageViewer.hidden = false;
    imageViewerOpen = true;
    document.body.classList.add('image-viewer-open');
}

function openImageViewer(imagePath, imageName, event) {
    // Cmd+click (macOS) / Ctrl+click (Windows/Linux): open full image in a new tab.
    if (event && (event.metaKey || event.ctrlKey)) {
        pendingThumbnailRefreshPath = imagePath;
        const imageUrl = `/api/image?path=${encodeURIComponent(imagePath)}`;
        window.open(imageUrl, '_blank', 'noopener,noreferrer');
        return;
    }

    syncImageViewerIndex(imagePath, imageName);

    if (!imageViewerOpen) {
        // Keep listing scroll on the previous history entry for Back from the viewer.
        saveScrollToCurrentHistory();
        // Distinct URL (adds `image=`) so Forward is not a duplicate listing entry.
        history.pushState(
            { imageViewer: true, imagePath, imageName },
            '',
            viewerHistoryUrl(imagePath)
        );
        activateImageViewerShell();
    } else {
        history.replaceState(
            { imageViewer: true, imagePath, imageName },
            '',
            viewerHistoryUrl(imagePath)
        );
    }

    showImageInViewer(imagePath, imageName);
}

/** Restore fullscreen view when landing on a history entry that includes `image=`. */
function openImageViewerFromHistory(imagePath, imageName) {
    syncImageViewerIndex(imagePath, imageName);
    activateImageViewerShell();
    showImageInViewer(imagePath, imageName);
}

function navigateImageViewer(delta) {
    if (!imageViewerOpen || currentImages.length === 0 || imageViewerIndex < 0) return;
    if (currentImages.length === 1) return;

    const nextIndex = (imageViewerIndex + delta + currentImages.length) % currentImages.length;
    imageViewerIndex = nextIndex;
    const image = currentImages[imageViewerIndex];
    history.replaceState(
        { imageViewer: true, imagePath: image.path, imageName: image.name },
        '',
        viewerHistoryUrl(image.path)
    );
    showImageInViewer(image.path, image.name);
}

function closeImageViewer({ fromPopstate = false } = {}) {
    if (!imageViewerOpen) return;
    imageViewerOpen = false;
    imageViewerIndex = -1;
    setImageViewerZoomed(false);
    imageViewer.hidden = true;
    imageViewerImg.removeAttribute('src');
    imageViewerImg.alt = '';
    imageViewerImg.style.cursor = '';
    document.body.classList.remove('image-viewer-open');
    if (imageViewerPreviousTitle) {
        document.title = imageViewerPreviousTitle;
        imageViewerPreviousTitle = '';
    }

    // Esc / backdrop: drop the synthetic history entry without a listing reload.
    if (!fromPopstate && imageViewerHistoryPushed) {
        imageViewerHistoryPushed = false;
        imageViewerIgnoreNextPopstate = true;
        history.back();
        return;
    }
    imageViewerHistoryPushed = false;
}

async function revealInFileManager(itemPath, isDirectory) {
    try {
        if (!isDirectory) {
            pendingThumbnailRefreshPath = itemPath;
        }

        const response = await fetch('/api/reveal', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ path: itemPath, isDirectory })
        });

        if (!response.ok) {
            throw new Error('Failed to open in file manager');
        }
    } catch (error) {
        console.error('Error opening in file manager:', error);
        alert('Error opening in file manager: ' + error.message);
    }
}

function refreshPendingThumbnail() {
    if (!pendingThumbnailRefreshPath) return;
    const imagePath = pendingThumbnailRefreshPath;
    pendingThumbnailRefreshPath = null;
    refreshThumbnailByPath(imagePath);
}

function refreshThumbnailByPath(imagePath) {
    const thumbnails = imagesList.querySelectorAll('.image-thumbnail');
    const target = Array.from(thumbnails).find((img) => img.dataset.imagePath === imagePath);
    if (!target) return;

    const container = target.closest('.image-item');
    if (container) {
        container.classList.add('is-loading');
        container.style.removeProperty('--thumb-ar');
        delete container.dataset.thumbOrientation;
    }

    const url = new URL(target.src, window.location.origin);
    url.searchParams.set('_t', Date.now().toString());
    target.src = url.pathname + url.search;
}

function confirmDeleteImage(imagePath, imageName) {
    itemToDelete = { path: imagePath, isFolder: false };
    deleteMessage.textContent = `Move "${imageName}" to the Trash? You can restore it from your system trash.`;
    deleteModal.classList.add('show');
}

function confirmDeleteFolder(folderPath, folderName) {
    itemToDelete = { path: folderPath, isFolder: true };
    deleteMessage.textContent = `Move the folder "${folderName}" and all its contents to the Trash? You can restore it from your system trash.`;
    deleteModal.classList.add('show');
}

function closeDeleteModal() {
    deleteModal.classList.remove('show');
    itemToDelete = null;
}

async function deleteItem() {
    if (!itemToDelete) return;

    try {
        const endpoint = itemToDelete.isFolder ? '/api/directory' : '/api/file';
        const response = await fetch(`${endpoint}?path=${encodeURIComponent(itemToDelete.path)}`, {
            method: 'DELETE'
        });

        if (!response.ok) {
            throw new Error('Failed to move item to trash');
        }

        const navigateUpAfter = itemToDelete.navigateUpAfter;
        closeDeleteModal();

        if (navigateUpAfter) {
            saveScrollToCurrentHistory();
            const parentPath = getParentPath();
            currentPath = parentPath;
            currentSearchQuery = null;
            syncSearchUiFromState();
            history.pushState({ scrollY: 0 }, '', urlForPath(parentPath));
            pendingScrollRestore = 0;
        }

        loadContent();
    } catch (error) {
        console.error('Error moving item to trash:', error);
        alert('Error moving item to trash: ' + error.message);
    }
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

/** For paths/names embedded in `onclick="...('...')"` — `escapeHtml` alone leaves `'` intact and breaks the JS string. */
function escapeJsSingleQuotedString(s) {
    return String(s)
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

function escapeForInlineHandlerArg(s) {
    return escapeHtml(escapeJsSingleQuotedString(s));
}
