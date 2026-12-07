#!/bin/bash
set -Eeuo pipefail

# Только локальный цикл ASAR-разработки. Не использовать для публикации пакетов.
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ "$#" -ne 3 ]; then
    echo "Использование: bash scripts/community-dev-rebuild.sh <готовый-app> <official.deb> <features.json>" >&2
    exit 2
fi
BASE="$(realpath "$1")"
DEB="$(realpath "$2")"
CONFIG="$(realpath "$3")"
FINAL="$REPO/codex-app-next"
# Только прежний штатный next или локальный кандидат как исходная база.
# Миграция с последнего проверенного кандидата нужна один раз.
if { [ "$BASE" != "$FINAL" ] && [ "$(dirname "$BASE")" != "$REPO/target" ]; } || [ ! -x "$BASE/ChatGPT" ]; then
    echo "Требуется готовая локальная сборка codex-app-next или target/" >&2; exit 2
fi
[ ! -L "$FINAL" ] || { echo "Dev-каталог не должен быть symlink" >&2; exit 2; }
[ -f "$DEB" ] && [ -f "$CONFIG" ] || exit 2
export CODEX_INSTALL_DIR="$FINAL" CODEX_LINUX_FEATURES_CONFIG="$CONFIG" CODEX_INSTALL_ALLOW_RUNNING=0
export CODEX_APP_ID=codex-desktop CODEX_APP_DISPLAY_NAME="ChatGPT Community"
unset CODEX_UPSTREAM_LINUX_REPOSITORY UPSTREAM_DEB CODEX_PATCH_REPORT_JSON CODEX_UPSTREAM_LINUX_METADATA_JSON
export TMPDIR="$REPO/target/community-dev-scratch"
mkdir -p "$TMPDIR"
CODEX_INSTALLER_SOURCE_ONLY=1
. "$REPO/install.sh"
CANDIDATE="$REPO/.codex-app-next.candidate-$"
dev_cleanup() {
    remove_tree_safely "$CANDIDATE"
    cleanup
}
trap dev_cleanup EXIT
[ ! -e "$CANDIDATE" ] && [ ! -L "$CANDIDATE" ] || error "Dev candidate already exists"
parse_args "$DEB"
validate_app_identity
check_deps
recover_pending_candidate_promotion "$FINAL"
assert_install_target_not_running

metadata="$WORK_DIR/upstream-linux-package.json"
resolve_upstream_linux_package "$metadata"
node "$REPO/scripts/lib/community-dev-base.js" base "$BASE" "$metadata"
info "Извлекаем только чистые ASAR и unpacked из проверенного пакета"
mkdir -p "$WORK_DIR/pristine"
dpkg-deb --fsys-tarfile "$UPSTREAM_DEB_PATH" | tar -xf - -C "$WORK_DIR/pristine" --wildcards \
    './usr/lib/chatgpt/resources/app.asar*' './usr/lib/chatgpt/resources/webview.asar*'
pristine="$WORK_DIR/pristine/usr/lib/chatgpt/resources"
node "$REPO/scripts/lib/community-dev-base.js" pristine "$BASE" "$metadata" "$pristine"
info "Создаем reflink-кандидат (без fallback на полное копирование)"
mkdir "$CANDIDATE"
cp -a --reflink=always "$BASE/." "$CANDIDATE/"
for name in app.asar webview.asar; do
    rm -f -- "$CANDIDATE/resources/$name"
    remove_tree_safely "$CANDIDATE/resources/$name.unpacked"
    cp -a --reflink=always "$pristine/$name" "$CANDIDATE/resources/$name"
    if [ -d "$pristine/$name.unpacked" ]; then
        cp -a --reflink=always "$pristine/$name.unpacked" "$CANDIDATE/resources/$name.unpacked"
    fi
done
INSTALL_DIR="$CANDIDATE"
CODEX_PATCH_REPORT_JSON="$WORK_DIR/patch-report.json"
patch_asar "$INSTALL_DIR"
cp "$CODEX_PATCH_REPORT_RESOLVED" "$INSTALL_DIR/.codex-linux/patch-report.json"
write_build_info "$UPSTREAM_DEB_PATH" "$metadata"
node "$REPO/scripts/lib/community-dev-base.js" mark "$BASE" "$INSTALL_DIR"
# Общая транзакционная публикация, проверка работающего процесса, один backup.
INSTALL_DIR="$FINAL"
promote_candidate_install "$CANDIDATE" "$FINAL"
info "Dev ASAR update complete: $FINAL/start.sh"
