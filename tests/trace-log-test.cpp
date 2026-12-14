#include <QtTest>

#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QStandardPaths>
#include <QTemporaryDir>

#include "../tracelog.h"

// Unit tests for the opt-in trace log (T6-3). Everything runs inside a
// temporary directory; the real user data location is never touched
// (defaultPath() is only inspected as a string).
class TraceLogTest : public QObject {
    Q_OBJECT
private:
    static QJsonObject sampleRecord()
    {
        QJsonArray samples;
        samples.append(QJsonObject{{"t", 0}, {"x", 1.0}, {"y", 1.5},
                                   {"device", "touch"}});
        samples.append(QJsonObject{{"t", 120}, {"x", 3.5}, {"y", 0.5},
                                   {"device", "touch"}});
        return QJsonObject{
            {"startedAt", "2026-12-14T07:00:00.000Z"},
            {"durationMs", 120},
            {"device", "touch"},
            {"language", "ja"},
            {"sensitivityPreset", "standard"},
            {"sendMode", "standard"},
            {"board", QJsonObject{{"width", 10.5}, {"height", 4}}},
            {"outcome", "completed"},
            {"tap", false},
            {"result", QJsonObject{{"sent", "a"},
                                   {"pending", ""},
                                   {"discarded", ""},
                                   {"finalText", "a"}}},
            {"samples", samples},
            {"events", QJsonArray{}},
            {"truncated", false},
        };
    }

private slots:
    void appendWritesJsonLinesWithStamps()
    {
        QTemporaryDir dir;
        QVERIFY(dir.isValid());
        const QString path = dir.path() + "/nested/traces.jsonl";

        const auto first = TraceLog::appendRecord(
            path, sampleRecord(), QStringLiteral("session-1"), 1);
        QVERIFY2(first.ok, qPrintable(first.error));
        QCOMPARE(first.record.value("schema").toInt(), 1);
        QCOMPARE(first.record.value("type").toString(),
                 QStringLiteral("trace"));
        QCOMPARE(first.record.value("sessionId").toString(),
                 QStringLiteral("session-1"));
        QCOMPARE(first.record.value("seq").toInt(), 1);
        QVERIFY(!first.record.value("recordedAt").toString().isEmpty());

        const auto second = TraceLog::appendRecord(
            path, sampleRecord(), QStringLiteral("session-1"), 2);
        QVERIFY2(second.ok, qPrintable(second.error));

        QFile file(path);
        QVERIFY(file.open(QIODevice::ReadOnly | QIODevice::Text));
        const QList<QByteArray> lines =
            file.readAll().trimmed().split('\n');
        QCOMPARE(lines.size(), 2);
        for (const QByteArray &line : lines) {
            const QJsonDocument doc = QJsonDocument::fromJson(line);
            QVERIFY(doc.isObject());
            // Fixture-ready: samples and the decoded result survive.
            QCOMPARE(doc.object().value("samples").toArray().size(), 2);
            QCOMPARE(doc.object()
                         .value("result")
                         .toObject()
                         .value("finalText")
                         .toString(),
                     QStringLiteral("a"));
        }
    }

    void logFileIsOwnerOnly()
    {
        QTemporaryDir dir;
        const QString path = dir.path() + "/traces.jsonl";
        QVERIFY(TraceLog::appendRecord(path, sampleRecord(),
                                       QStringLiteral("s"), 1)
                    .ok);
        const QFileDevice::Permissions perms = QFileInfo(path).permissions();
        QVERIFY(perms & QFileDevice::ReadOwner);
        QVERIFY(!(perms & QFileDevice::ReadGroup));
        QVERIFY(!(perms & QFileDevice::ReadOther));
        QVERIFY(!(perms & QFileDevice::WriteGroup));
        QVERIFY(!(perms & QFileDevice::WriteOther));
    }

    void invalidRecordsAreRejected()
    {
        QTemporaryDir dir;
        const QString path = dir.path() + "/traces.jsonl";

        QJsonObject noSamples = sampleRecord();
        noSamples.insert("samples", QJsonArray{});
        QVERIFY(!TraceLog::appendRecord(path, noSamples,
                                        QStringLiteral("s"), 1)
                     .ok);
        QVERIFY(!QFile::exists(path));

        QJsonObject badOutcome = sampleRecord();
        badOutcome.insert("outcome", "mystery");
        QVERIFY(!TraceLog::appendRecord(path, badOutcome,
                                        QStringLiteral("s"), 1)
                     .ok);

        QJsonObject decreasing = sampleRecord();
        QJsonArray samples;
        samples.append(QJsonObject{{"t", 100}, {"x", 0}, {"y", 0}});
        samples.append(QJsonObject{{"t", 50}, {"x", 0}, {"y", 0}});
        decreasing.insert("samples", samples);
        QVERIFY(!TraceLog::appendRecord(path, decreasing,
                                        QStringLiteral("s"), 1)
                     .ok);
        QVERIFY(!QFile::exists(path));
    }

    void removeLogDeletesAndToleratesAbsence()
    {
        QTemporaryDir dir;
        const QString path = dir.path() + "/traces.jsonl";
        QString error;
        bool existed = true;
        QVERIFY(TraceLog::removeLog(path, &error, &existed));
        QVERIFY(!existed);

        QVERIFY(TraceLog::appendRecord(path, sampleRecord(),
                                       QStringLiteral("s"), 1)
                    .ok);
        QVERIFY(QFile::exists(path));
        QVERIFY(TraceLog::removeLog(path, &error, &existed));
        QVERIFY(existed);
        QVERIFY(!QFile::exists(path));
    }

    void defaultPathIsUnderUserData()
    {
        const QString path = TraceLog::defaultPath();
        QVERIFY(path.endsWith(QStringLiteral("/kana-nazori/traces.jsonl")));
        const QString base = QStandardPaths::writableLocation(
            QStandardPaths::GenericDataLocation);
        if (!base.isEmpty())
            QVERIFY(path.startsWith(base));
    }
};

QTEST_MAIN(TraceLogTest)
#include "trace-log-test.moc"
