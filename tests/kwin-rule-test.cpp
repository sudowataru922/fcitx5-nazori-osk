#include "../kwinrule.h"

#include <QFile>
#include <QTemporaryDir>
#include <QtTest>

class KWinRuleTest : public QObject {
    Q_OBJECT
private:
    static QString readFile(const QString &path)
    {
        QFile file(path);
        if (!file.open(QIODevice::ReadOnly))
            return QString();
        return QString::fromUtf8(file.readAll());
    }
    static void writeFile(const QString &path, const QString &content)
    {
        QFile file(path);
        QVERIFY(file.open(QIODevice::WriteOnly));
        file.write(content.toUtf8());
    }
    static KWinRule::Result install(const QString &path)
    {
        return KWinRule::installKeepAboveRule(
            path, QStringLiteral("kana-nazori"), QStringLiteral("なぞり入力"));
    }

private slots:
    void absentFileCreatesOrderFormat()
    {
        QTemporaryDir dir;
        QVERIFY(dir.isValid());
        const QString path = dir.path() + QStringLiteral("/sub/kwinrulesrc");
        const auto result = install(path);
        QCOMPARE(result.status, KWinRule::Status::Installed);
        const QString content = readFile(path);
        QVERIFY(content.contains(QStringLiteral("[General]\nOrder=")));
        QVERIFY(!content.contains(QStringLiteral("\nrules=")));
        QVERIFY(!content.contains(QStringLiteral("\ncount=")));
        QVERIFY(content.contains(QStringLiteral("wmclass=kana-nazori")));
        QVERIFY(content.contains(QStringLiteral("wmclassmatch=1")));
        QVERIFY(content.contains(QStringLiteral("title=なぞり入力")));
        QVERIFY(content.contains(QStringLiteral("titlematch=2")));
        QVERIFY(content.contains(QStringLiteral("above=true")));
        QVERIFY(content.contains(QStringLiteral("aboverule=2")));
        QVERIFY(KWinRule::hasKeepAboveRule(path, QStringLiteral("kana-nazori"),
                                           QStringLiteral("なぞり入力")));
        // Second run: already present, no duplicate, file unchanged.
        const auto again = install(path);
        QCOMPARE(again.status, KWinRule::Status::AlreadyPresent);
        QCOMPARE(readFile(path), content);
    }

    void existingOrderFilePreservesOtherRules()
    {
        QTemporaryDir dir;
        const QString path = dir.path() + QStringLiteral("/kwinrulesrc");
        writeFile(path, QStringLiteral(
                            "# user comment\n"
                            "[General]\n"
                            "Order=11111111-1111-1111-1111-111111111111\n"
                            "rules=\n"
                            "\n"
                            "[11111111-1111-1111-1111-111111111111]\n"
                            "Description=Other app\n"
                            "wmclass=other\n"
                            "above=true\n"));
        const auto result = install(path);
        QCOMPARE(result.status, KWinRule::Status::Installed);
        const QString content = readFile(path);
        QVERIFY(content.contains(QStringLiteral("# user comment")));
        QVERIFY(content.contains(QStringLiteral("Description=Other app")));
        QVERIFY(content.contains(QStringLiteral(
            "Order=11111111-1111-1111-1111-111111111111,")));
        // Plasma 6.8 danger: rules= must stay empty when Order exists.
        QVERIFY(content.contains(QStringLiteral("\nrules=\n")));
        // One-time backup of the original file.
        QVERIFY(QFile::exists(path + QStringLiteral(".kana-nazori.bak")));
        QVERIFY(readFile(path + QStringLiteral(".kana-nazori.bak"))
                    .contains(QStringLiteral("Description=Other app")));
    }

    void existingRulesCountFileUpdatesLegacyFormat()
    {
        QTemporaryDir dir;
        const QString path = dir.path() + QStringLiteral("/kwinrulesrc");
        writeFile(path, QStringLiteral(
                            "[General]\n"
                            "count=1\n"
                            "rules=11111111-1111-1111-1111-111111111111\n"
                            "\n"
                            "[11111111-1111-1111-1111-111111111111]\n"
                            "Description=Other app\n"
                            "wmclass=other\n"));
        const auto result = install(path);
        QCOMPARE(result.status, KWinRule::Status::Installed);
        const QString content = readFile(path);
        QVERIFY(!content.contains(QStringLiteral("Order=")));
        QVERIFY(content.contains(QStringLiteral("count=2")));
        QVERIFY(content.contains(QStringLiteral(
            "rules=11111111-1111-1111-1111-111111111111,")));
        QVERIFY(content.contains(QStringLiteral("Description=Other app")));
    }

    void existingMatchingRuleAlreadyAboveIsUntouched()
    {
        QTemporaryDir dir;
        const QString path = dir.path() + QStringLiteral("/kwinrulesrc");
        const QString original = QStringLiteral(
            "[General]\n"
            "Order=aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa\n"
            "\n"
            "[aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa]\n"
            "Description=なぞり入力: 常に最前面 (Kana Nazori)\n"
            "wmclass=kana-nazori\n"
            "above=true\n"
            "aboverule=2\n");
        writeFile(path, original);
        const auto result = install(path);
        QCOMPARE(result.status, KWinRule::Status::AlreadyPresent);
        QCOMPARE(readFile(path), original);
        QVERIFY(!QFile::exists(path + QStringLiteral(".kana-nazori.bak")));
    }

    void existingMatchingRuleWithoutAboveIsUpdatedInPlace()
    {
        QTemporaryDir dir;
        const QString path = dir.path() + QStringLiteral("/kwinrulesrc");
        writeFile(path, QStringLiteral(
                            "[General]\n"
                            "Order=aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa\n"
                            "\n"
                            "[aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa]\n"
                            "Description=なぞり入力: 常に最前面 (Kana Nazori)\n"
                            "wmclass=kana-nazori\n"
                            "above=false\n"));
        const auto result = install(path);
        QCOMPARE(result.status, KWinRule::Status::Updated);
        QCOMPARE(result.ruleId,
                 QStringLiteral("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"));
        const QString content = readFile(path);
        QVERIFY(content.contains(QStringLiteral("above=true")));
        QVERIFY(content.contains(QStringLiteral("aboverule=2")));
        // No second rule section was added.
        QCOMPARE(content.count(QStringLiteral("wmclass=kana-nazori")), 1);
    }

    void manualTitleOnlyRuleCountsAsPresent()
    {
        // The user enabled "always on top" manually before this feature
        // existed; the old wmclass may differ. Do not duplicate or
        // rewrite their rule.
        QTemporaryDir dir;
        const QString path = dir.path() + QStringLiteral("/kwinrulesrc");
        const QString original = QStringLiteral(
            "[General]\n"
            "Order=bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb\n"
            "\n"
            "[bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb]\n"
            "Description=なぞり入力\n"
            "title=なぞり入力\n"
            "titlematch=1\n"
            "wmclass=org.kana.Nazori\n"
            "wmclassmatch=1\n"
            "above=true\n"
            "aboverule=2\n");
        writeFile(path, original);
        QVERIFY(KWinRule::hasKeepAboveRule(path, QStringLiteral("kana-nazori"),
                                           QStringLiteral("なぞり入力")));
        const auto result = install(path);
        QCOMPARE(result.status, KWinRule::Status::AlreadyPresent);
        QCOMPARE(readFile(path), original);
    }

    void unlistedMatchingRuleGetsListed()
    {
        QTemporaryDir dir;
        const QString path = dir.path() + QStringLiteral("/kwinrulesrc");
        writeFile(path, QStringLiteral(
                            "[General]\n"
                            "Order=11111111-1111-1111-1111-111111111111\n"
                            "\n"
                            "[aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa]\n"
                            "wmclass=kana-nazori\n"
                            "above=true\n"
                            "aboverule=2\n"));
        const auto result = install(path);
        QCOMPARE(result.status, KWinRule::Status::Updated);
        QVERIFY(readFile(path).contains(QStringLiteral(
            "Order=11111111-1111-1111-1111-111111111111,"
            "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")));
    }

    void malformedContentDoesNotCrashOrVanish()
    {
        QTemporaryDir dir;
        const QString path = dir.path() + QStringLiteral("/kwinrulesrc");
        writeFile(path, QStringLiteral(
                            "this is not ini at all\n"
                            "[broken\n"
                            "=orphan value\n"
                            "[General]\n"
                            "Order=\n"
                            "nonsense line\n"));
        const auto result = install(path);
        QCOMPARE(result.status, KWinRule::Status::Installed);
        const QString content = readFile(path);
        QVERIFY(content.contains(QStringLiteral("this is not ini at all")));
        QVERIFY(content.contains(QStringLiteral("nonsense line")));
        QVERIFY(content.contains(QStringLiteral("wmclass=kana-nazori")));
    }

    void flickOskRuleCoexistsUntouched()
    {
        // This app is separate from fcitx5-flick-osk: its keep-above rule
        // (different wmclass/title/marker) must neither count as ours nor
        // be modified when our rule is installed alongside it.
        QTemporaryDir dir;
        QVERIFY(dir.isValid());
        const QString path = dir.path() + QStringLiteral("/kwinrulesrc");
        const QString flickRule = QStringLiteral(
            "[aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa]\n"
            "Description=かなフリック: 常に最前面 (Kana Flick)\n"
            "wmclass=kana-flick\n"
            "title=かなフリック\n"
            "above=true\n"
            "aboverule=2\n");
        writeFile(path, QStringLiteral(
                            "[General]\n"
                            "Order=aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa\n"
                            "\n") + flickRule);
        QVERIFY(!KWinRule::hasKeepAboveRule(
            path, QStringLiteral("kana-nazori"),
            QStringLiteral("なぞり入力")));
        const auto result = install(path);
        QCOMPARE(result.status, KWinRule::Status::Installed);
        const QString content = readFile(path);
        QVERIFY(content.contains(flickRule));
        QVERIFY(content.contains(QStringLiteral("wmclass=kana-nazori")));
        QVERIFY(content.contains(QStringLiteral(
            "Order=aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa,")));
    }

    void emptyFileIsTreatedAsNew()
    {
        QTemporaryDir dir;
        const QString path = dir.path() + QStringLiteral("/kwinrulesrc");
        writeFile(path, QString());
        const auto result = install(path);
        QCOMPARE(result.status, KWinRule::Status::Installed);
        QVERIFY(readFile(path).contains(QStringLiteral("Order=")));
    }
};

QTEST_MAIN(KWinRuleTest)
#include "kwin-rule-test.moc"
