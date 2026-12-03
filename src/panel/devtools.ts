// Registers the Sluice panel in DevTools.
// The paths are from the extension root, not from this page.
import { panelTitle } from './panel-title';

chrome.devtools.panels.create(panelTitle(chrome.runtime.getManifest()), 'icons/icon-32.png', 'panel/panel.html');
