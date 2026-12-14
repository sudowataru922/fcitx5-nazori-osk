#include "tracelog.h"

#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QStandardPaths>
#include <cmath>

namespace TraceLog {
namespace {

constexpr int kSchemaVersion = 1;
constexpr int kMaxSamples = 10000;
constexpr int kMaxEvents = 1000;
constexpr int kMaxTextLength = 500;

bool isFiniteNumber(const QJsonValue &value)
{
    return value.isDouble() && std::isfinite(value.toDouble());
}

// Returns an error message, or an empty string when the record is usable
// as a future decoder fixture. The QML side builds the record; this is
// the guard that keeps a malformed record out of the log file.
QString validate(const QJsonObject &input)
{
    const QString outcome = input.value(QStringLiteral("outcome")).toString();
    if (outcome != QStringLiteral("completed") &&
        outcome != QStringLiteral("cancelled"))
        return QStringLiteral("outcome must be completed/cancelled");

    const QJsonArray samples = input.value(QStringLiteral("samples")).toArray();
    if (samples.isEmpty() || samples.size() > kMaxSamples)
        return QStringLiteral("samples must contain 1..%1 entries")
            .arg(kMaxSamples);
    double lastT = -1;
    for (const QJsonValue &value : samples) {
        const QJsonObject sample = value.toObject();
        if (!isFiniteNumber(sample.value(QStringLiteral("t"))) ||
            !isFiniteNumber(sample.value(QStringLiteral("x"))) ||
            !isFiniteNumber(sample.value(QStringLiteral("y"))))
            return QStringLiteral("sample without numeric t/x/y");
        const double t = sample.value(QStringLiteral("t")).toDouble();
        if (t < lastT)
            return QStringLiteral("sample timestamps must not decrease");
        lastT = t;
    }

    const QJsonObject result = input.value(QStringLiteral("result")).toObject();
    if (!result.value(QStringLiteral("finalText")).isString() ||
        result.value(QStringLiteral("finalText")).toString().size() >
            kMaxTextLength)
        return QStringLiteral("result.finalText missing or too long");

    const QJsonArray events = input.value(QStringLiteral("events")).toArray();
    if (events.size() > kMaxEvents)
        return QStringLiteral("too many events");
    return QString();
}

} // namespace

QString defaultPath()
{
    QString base = QStandardPaths::writableLocation(
        QStandardPaths::GenericDataLocation);
    if (base.isEmpty())
        base = QDir::homePath() + QStringLiteral("/.local/share");
    return base + QStringLiteral("/kana-nazori/traces.jsonl");
}

AppendResult appendRecord(const QString &path, const QJsonObject &input,
                          const QString &sessionId, int sequence)
{
    AppendResult result;
    const QString problem = validate(input);
    if (!problem.isEmpty()) {
        result.error = problem;
        return result;
    }

    QJsonObject record = input;
    record.insert(QStringLiteral("schema"), kSchemaVersion);
    record.insert(QStringLiteral("type"), QStringLiteral("trace"));
    record.insert(QStringLiteral("sessionId"), sessionId);
    record.insert(QStringLiteral("seq"), sequence);
    record.insert(QStringLiteral("recordedAt"),
                  QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs));

    const QFileInfo info(path);
    if (!QDir().mkpath(info.absolutePath())) {
        result.error = QStringLiteral("cannot create directory: %1")
                           .arg(info.absolutePath());
        return result;
    }
    QFile file(path);
    if (!file.open(QIODevice::Append | QIODevice::Text)) {
        result.error = file.errorString();
        return result;
    }
    // The log contains input text; keep it owner-only even if a previous
    // version or a manual copy left it more readable.
    file.setPermissions(QFileDevice::ReadOwner | QFileDevice::WriteOwner);
    const QByteArray line =
        QJsonDocument(record).toJson(QJsonDocument::Compact) + '\n';
    if (file.write(line) != line.size() || !file.flush()) {
        result.error = file.errorString();
        return result;
    }
    result.ok = true;
    result.record = record;
    return result;
}

bool removeLog(const QString &path, QString *error, bool *existed)
{
    if (existed)
        *existed = QFile::exists(path);
    if (!QFile::exists(path))
        return true;
    QFile file(path);
    if (!file.remove()) {
        if (error)
            *error = file.errorString();
        return false;
    }
    return true;
}

} // namespace TraceLog
