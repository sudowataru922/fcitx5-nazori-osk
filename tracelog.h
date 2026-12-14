#pragma once

#include <QJsonObject>
#include <QString>

// Opt-in trace recording (task T6-3, requirement FR-14).
//
// Recording is OFF by default and the on/off state is never persisted:
// every launch starts with recording disabled, so a forgotten toggle can
// never keep recording across restarts. While explicitly enabled, each
// completed trace is appended as one JSON object per line (JSONL) to a
// local file under the user's data directory. Nothing is sent anywhere;
// the user hands the file to Muse manually for threshold tuning /
// fixture creation. See README.md ("軌跡記録") for the record format.
namespace TraceLog {

// ~/.local/share/kana-nazori/traces.jsonl (GenericDataLocation based, so
// XDG_DATA_HOME is honored). Computing the path touches nothing.
QString defaultPath();

struct AppendResult {
    bool ok = false;
    QString error;
    QJsonObject record; // the record as written (with added fields)
};

// Validate `input` (built by the QML side: samples, result, preset,
// send mode, ...), stamp it with schema/session/sequence/recordedAt,
// and append it as a single JSONL line. Creates parent directories and
// restricts the file to owner read/write, since it contains input text.
AppendResult appendRecord(const QString &path, const QJsonObject &input,
                          const QString &sessionId, int sequence);

// Remove the log file. Succeeds when the file does not exist;
// `existed` (when given) reports whether there was anything to delete.
bool removeLog(const QString &path, QString *error, bool *existed = nullptr);

} // namespace TraceLog
