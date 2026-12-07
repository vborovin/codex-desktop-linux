"use strict";

const { ArchiveStore } = require("./archive-store.js");

// Вызывать только после остановки синхронизации, лучше при закрытом клиенте.
// Не передаем данные бесед или идентификаторы учетной записи в stdout.
function main(args, { store = new ArchiveStore(), print = console.log, report = console.error } = {}) {
  const inspect = args.length === 3 && args[2] === "--check";
  if ((args.length !== 2 && !inspect) || args[0] !== "--account" || !/^[a-f0-9]{64}$/.test(args[1])) {
    report("Использование: node rebuild-derived.js --account <64-символьный ключ каталога аккаунта> [--check]");
    return 2;
  }
  try {
    const result = inspect ? store.inspectDerived(args[1], n => report("Проверено записей: " + n)) : store.rebuildDerived(args[1]);
    print(JSON.stringify(result));
    return inspect && !result.healthy ? 3 : 0;
  } catch (error) {
    const codes = new Set(["ACCOUNT_NOT_FOUND", "INVALID_ACCOUNT_KEY", "ARCHIVE_BUSY", "ARCHIVE_INTEGRITY",
      "INVALID_SNAPSHOT", "INVALID_ARCHIVE_ENTRY", "INVALID_ARCHIVE_JSON", "INVALID_PROJECT",
      "UNSAFE_DIRECTORY", "UNSAFE_FILE", "UNSAFE_ROOT", "ARCHIVE_CHANGED", "PAYLOAD_LIMIT", "EACCES", "ENOSPC", "EROFS"]);
    report((inspect ? "Не удалось проверить представления: " : "Не удалось перестроить представления: ") + (codes.has(error?.code) ? error.code : "REBUILD_FAILED"));
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { main };
