#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_UUID="nexstage@nexvar"
TARGET_DIR="${HOME}/.local/share/gnome-shell/extensions/${EXT_UUID}"

if [[ "${1:-}" == "--sync-from-local" ]]; then
    echo "Syncing live extension from ${TARGET_DIR} -> ${REPO_DIR}..."
    cp "${TARGET_DIR}/extension.js" "${REPO_DIR}/extension.js"
    cp "${TARGET_DIR}/prefs.js" "${REPO_DIR}/prefs.js"
    cp "${TARGET_DIR}/metadata.json" "${REPO_DIR}/metadata.json"
    mkdir -p "${REPO_DIR}/schemas"
    cp "${TARGET_DIR}/schemas/org.gnome.shell.extensions.nexstage.gschema.xml" \
       "${REPO_DIR}/schemas/org.gnome.shell.extensions.nexstage.gschema.xml"
    echo "Done. Run 'git status' and 'git diff' to review changes."
    exit 0
fi

echo "Installing ${EXT_UUID} to ${TARGET_DIR}..."
mkdir -p "${TARGET_DIR}/schemas"
cp "${REPO_DIR}/extension.js" "${TARGET_DIR}/extension.js"
cp "${REPO_DIR}/prefs.js" "${TARGET_DIR}/prefs.js"
cp "${REPO_DIR}/metadata.json" "${TARGET_DIR}/metadata.json"
cp "${REPO_DIR}/schemas/org.gnome.shell.extensions.nexstage.gschema.xml" \
   "${TARGET_DIR}/schemas/org.gnome.shell.extensions.nexstage.gschema.xml"

glib-compile-schemas "${TARGET_DIR}/schemas"

if [[ "${1:-}" == "--apply-macos-preset" ]]; then
    echo "Applying recommended macOS Stage Manager preset..."
    SCHEMA_DIR="${TARGET_DIR}/schemas"
    SCHEMA_ID="org.gnome.shell.extensions.nexstage"
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" layout-mode 'vertical'
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" panel-position 'left'
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" activate-mode 'focus'
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" hide-active-group true
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" persistent-mode true
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" reserve-screen-space false
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" show-panel-background false
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" show-app-label false
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" highlight-active false
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" inactive-tilt 8
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" inactive-scale 92
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" thumbnail-size 90
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" vert-spacing 14
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" panel-margin 4
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" max-recent-groups 6
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" intercept-system-switch true
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" click-desktop-to-reveal true
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" nudge-new-windows true
    gsettings --schemadir "${SCHEMA_DIR}" set "${SCHEMA_ID}" mru-ordering true
fi

echo "Installed successfully! On Wayland, please log out and log back in for changes to take effect."
