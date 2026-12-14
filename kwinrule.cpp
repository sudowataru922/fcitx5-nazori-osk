#include "kwinrule.h"

#include <QDBusConnection>
#include <QDBusMessage>
#include <QDBusPendingCallWatcher>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QSaveFile>
#include <QSet>
#include <QStandardPaths>
#include <QStringDecoder>
#include <QUuid>
#include <algorithm>

namespace KWinRule {
namespace {

// Minimal line-based INI model. We keep every original line (comments,
// blank lines, malformed lines) and only rewrite the lines we must, so
// other rules and user edits survive untouched.
struct Section {
    QString name;
    int headerLine = -1;
    int endLine = -1; // exclusive: first line of the next section / EOF
};

struct IniFile {
    QStringList lines;
    QList<Section> sections;

    void parse()
    {
        sections.clear();
        for (int i = 0; i < lines.size(); ++i) {
            const QString trimmed = lines.at(i).trimmed();
            if (trimmed.startsWith(QLatin1Char('['))
                && trimmed.endsWith(QLatin1Char(']')) && trimmed.size() > 2) {
                if (!sections.isEmpty())
                    sections.last().endLine = i;
                sections.append({trimmed.mid(1, trimmed.size() - 2).trimmed(), i, -1});
            }
        }
        if (!sections.isEmpty())
            sections.last().endLine = lines.size();
    }

    const Section *findSection(const QString &name) const
    {
        for (const Section &s : sections) {
            if (s.name.compare(name, Qt::CaseInsensitive) == 0)
                return &s;
        }
        return nullptr;
    }

    // Line index of key within section, or -1. Last occurrence wins,
    // matching KConfig behaviour.
    int keyLine(const Section &section, const QString &key) const
    {
        int found = -1;
        for (int i = section.headerLine + 1; i < section.endLine; ++i) {
            const QString line = lines.at(i).trimmed();
            if (line.isEmpty() || line.startsWith(QLatin1Char('#'))
                || line.startsWith(QLatin1Char(';')))
                continue;
            const int eq = line.indexOf(QLatin1Char('='));
            if (eq <= 0)
                continue;
            if (line.left(eq).trimmed().compare(key, Qt::CaseInsensitive) == 0)
                found = i;
        }
        return found;
    }

    bool hasKey(const Section &section, const QString &key) const
    {
        return keyLine(section, key) >= 0;
    }

    QString value(const Section &section, const QString &key) const
    {
        const int i = keyLine(section, key);
        if (i < 0)
            return QString();
        const QString line = lines.at(i);
        return line.mid(line.indexOf(QLatin1Char('=')) + 1).trimmed();
    }

    // Set key=value inside section, replacing the existing line or
    // inserting before the section's trailing blank lines.
    // Returns true when the content actually changed.
    bool setValue(const QString &sectionName, const QString &key,
                  const QString &newValue)
    {
        parse();
        const Section *section = findSection(sectionName);
        if (!section)
            return false;
        const QString newLine = key + QLatin1Char('=') + newValue;
        const int i = keyLine(*section, key);
        if (i >= 0) {
            if (lines.at(i) == newLine)
                return false;
            lines[i] = newLine;
            return true;
        }
        int insertAt = section->endLine;
        while (insertAt > section->headerLine + 1
               && lines.at(insertAt - 1).trimmed().isEmpty())
            --insertAt;
        lines.insert(insertAt, newLine);
        parse();
        return true;
    }
};

bool isTrueValue(const QString &value)
{
    const QString v = value.trimmed().toLower();
    return v == QStringLiteral("true") || v == QStringLiteral("1")
        || v == QStringLiteral("yes");
}

bool isFalseValue(const QString &value)
{
    const QString v = value.trimmed().toLower();
    return v == QStringLiteral("false") || v == QStringLiteral("0")
        || v == QStringLiteral("no");
}

// KWin rule enforcement values (Rules enum): Unused=0, DontAffect=1,
// Force=2, Apply=3, Remember=4, ApplyNow=5, ForceTemporarily=6.
// acceptfocus is a ForceRule property, so only Force (2) and
// ForceTemporarily (6) actually enforce the value.
bool isForceRuleValue(const QString &value)
{
    return value == QStringLiteral("2") || value == QStringLiteral("6");
}

QStringList parseIdList(const QString &value)
{
    QStringList ids;
    for (const QString &part : value.split(QLatin1Char(','))) {
        const QString id = part.trimmed();
        if (!id.isEmpty() && !ids.contains(id, Qt::CaseInsensitive))
            ids.append(id);
    }
    return ids;
}

enum class ListFormat { Order, RulesCount, None };

struct Loaded {
    IniFile ini;
    bool fileExists = false;
    bool fileNonEmpty = false;
    QString error;
};

Loaded loadIni(const QString &configPath)
{
    Loaded loaded;
    QFile file(configPath);
    if (!file.exists())
        return loaded;
    loaded.fileExists = true;
    if (!file.open(QIODevice::ReadOnly)) {
        loaded.error = QStringLiteral("KWinルールファイルを開けません: %1")
                           .arg(file.errorString());
        return loaded;
    }
    const QByteArray bytes = file.readAll();
    loaded.fileNonEmpty = !bytes.trimmed().isEmpty();
    QStringDecoder decoder(QStringDecoder::Utf8);
    const QString text = decoder.decode(bytes);
    if (decoder.hasError()) {
        loaded.error = QStringLiteral(
            "KWinルールファイルがUTF-8として読めないため、変更しませんでした");
        return loaded;
    }
    QString normalized = text;
    normalized.replace(QStringLiteral("\r\n"), QStringLiteral("\n"));
    loaded.ini.lines = normalized.split(QLatin1Char('\n'));
    // Drop the artificial last empty line from a trailing newline; we
    // re-add exactly one newline when writing.
    if (!loaded.ini.lines.isEmpty() && loaded.ini.lines.last().isEmpty())
        loaded.ini.lines.removeLast();
    loaded.ini.parse();
    return loaded;
}

ListFormat listFormat(const IniFile &ini)
{
    const Section *general = ini.findSection(QStringLiteral("General"));
    if (!general)
        return ListFormat::None;
    if (ini.hasKey(*general, QStringLiteral("Order")))
        return ListFormat::Order;
    if (ini.hasKey(*general, QStringLiteral("rules"))
        || ini.hasKey(*general, QStringLiteral("count")))
        return ListFormat::RulesCount;
    return ListFormat::None;
}

QStringList listedRuleIds(const IniFile &ini)
{
    const Section *general = ini.findSection(QStringLiteral("General"));
    if (!general)
        return {};
    switch (listFormat(ini)) {
    case ListFormat::Order:
        return parseIdList(ini.value(*general, QStringLiteral("Order")));
    case ListFormat::RulesCount:
        return parseIdList(ini.value(*general, QStringLiteral("rules")));
    case ListFormat::None:
        return {};
    }
    return {};
}

bool isListed(const IniFile &ini, const QString &ruleId)
{
    // With no list format at all, KWin versions that discover rule
    // sections directly may still apply them; treat sections as listed
    // so we do not churn the file. installKeepAboveRule() adds a list
    // when it creates/updates a rule anyway.
    if (listFormat(ini) == ListFormat::None)
        return true;
    return listedRuleIds(ini).contains(ruleId, Qt::CaseInsensitive);
}

struct Match {
    QString ruleId;
    bool owned = false;     // our description marker or wmclass match
    bool keepAbove = false; // above=true (and force, for owned rules)
    // acceptfocus=false enforced (force for owned rules; a manual
    // title-only rule with acceptfocus=false counts as the user's
    // explicit choice, mirroring keepAbove).
    bool noAcceptFocus = false;
    // The user explicitly forced acceptfocus=true somewhere; respect
    // that choice instead of fighting it with our own rule.
    bool forcedAcceptFocus = false;
};

QList<Match> findMatches(const IniFile &ini, const QString &wmClass,
                         const QString &title)
{
    QList<Match> matches;
    for (const Section &section : ini.sections) {
        if (section.name.compare(QStringLiteral("General"),
                                 Qt::CaseInsensitive) == 0)
            continue;
        const QString description = ini.value(section, QStringLiteral("Description"));
        const QString ruleClass = ini.value(section, QStringLiteral("wmclass"));
        const QString ruleTitle = ini.value(section, QStringLiteral("title"));
        const bool byDescription =
            description.compare(descriptionMarker(), Qt::CaseInsensitive) == 0;
        const bool byClass = !ruleClass.isEmpty()
            && ruleClass.compare(wmClass, Qt::CaseInsensitive) == 0;
        const bool byTitle = !ruleTitle.isEmpty()
            && (ruleTitle.compare(title, Qt::CaseInsensitive) == 0
                || title.contains(ruleTitle, Qt::CaseInsensitive)
                || ruleTitle.contains(title, Qt::CaseInsensitive));
        if (!byDescription && !byClass && !byTitle)
            continue;
        Match match;
        match.ruleId = section.name;
        match.owned = byDescription || byClass;
        const bool above = isTrueValue(ini.value(section, QStringLiteral("above")));
        const QString aboveRule = ini.value(section, QStringLiteral("aboverule"));
        // For rules we own/manage, require Force (2) to count as done.
        // For a user's manual title-only rule, above=true is their
        // explicit choice; respect it without rewriting their rule.
        match.keepAbove = above && (!match.owned || aboveRule == QStringLiteral("2"));
        const QString acceptFocus =
            ini.value(section, QStringLiteral("acceptfocus"));
        const QString acceptFocusRule =
            ini.value(section, QStringLiteral("acceptfocusrule"));
        match.noAcceptFocus = isFalseValue(acceptFocus)
            && (!match.owned || isForceRuleValue(acceptFocusRule));
        match.forcedAcceptFocus = isTrueValue(acceptFocus)
            && isForceRuleValue(acceptFocusRule);
        matches.append(match);
    }
    return matches;
}

// Make sure ruleId appears in the rule list, preserving the file's
// existing format. Returns true when lines changed.
bool ensureListed(IniFile &ini, const QString &ruleId)
{
    const ListFormat format = listFormat(ini);
    if (format == ListFormat::Order) {
        QStringList ids = listedRuleIds(ini);
        if (ids.contains(ruleId, Qt::CaseInsensitive))
            return false;
        ids.append(ruleId);
        // Never touch rules= here: on Plasma 6.8 a populated rules=
        // alongside Order can make KWin drop the other rules.
        return ini.setValue(QStringLiteral("General"), QStringLiteral("Order"),
                            ids.join(QLatin1Char(',')));
    }
    if (format == ListFormat::RulesCount) {
        QStringList ids = listedRuleIds(ini);
        bool changed = false;
        if (!ids.contains(ruleId, Qt::CaseInsensitive)) {
            ids.append(ruleId);
            changed = ini.setValue(QStringLiteral("General"),
                                   QStringLiteral("rules"),
                                   ids.join(QLatin1Char(','))) || changed;
        }
        changed = ini.setValue(QStringLiteral("General"),
                               QStringLiteral("count"),
                               QString::number(ids.size())) || changed;
        return changed;
    }
    // No list yet. Introduce Order (Plasma 6.8 format), listing every
    // existing rule section so none of them get orphaned.
    QStringList ids;
    for (const Section &section : ini.sections) {
        if (section.name.compare(QStringLiteral("General"),
                                 Qt::CaseInsensitive) != 0)
            ids.append(section.name);
    }
    if (!ids.contains(ruleId, Qt::CaseInsensitive))
        ids.append(ruleId);
    if (!ini.findSection(QStringLiteral("General"))) {
        ini.lines.insert(0, QStringLiteral("[General]"));
        ini.parse();
    }
    return ini.setValue(QStringLiteral("General"), QStringLiteral("Order"),
                        ids.join(QLatin1Char(',')));
}

bool writeIni(const QString &configPath, const IniFile &ini,
              bool backupExisting, QString *error)
{
    const QFileInfo info(configPath);
    if (!QDir().mkpath(info.absolutePath())) {
        *error = QStringLiteral("設定ディレクトリを作成できません: %1")
                     .arg(info.absolutePath());
        return false;
    }
    if (backupExisting) {
        const QString backupPath = configPath + QStringLiteral(".kana-nazori.bak");
        if (!QFile::exists(backupPath) && QFile::exists(configPath)
            && !QFile::copy(configPath, backupPath)) {
            *error = QStringLiteral(
                "既存のKWinルールファイルのバックアップを作成できないため、変更しませんでした");
            return false;
        }
    }
    QSaveFile file(configPath);
    if (!file.open(QIODevice::WriteOnly | QIODevice::Text)) {
        *error = QStringLiteral("KWinルールファイルを書き込めません: %1")
                     .arg(file.errorString());
        return false;
    }
    const QByteArray bytes =
        (ini.lines.join(QLatin1Char('\n')) + QLatin1Char('\n')).toUtf8();
    if (file.write(bytes) != bytes.size() || !file.commit()) {
        *error = QStringLiteral("KWinルールファイルを書き込めません: %1")
                     .arg(file.errorString());
        return false;
    }
    return true;
}

} // namespace

QString defaultConfigPath()
{
    QString configHome = qEnvironmentVariable("XDG_CONFIG_HOME");
    if (configHome.isEmpty())
        configHome = QStandardPaths::writableLocation(QStandardPaths::ConfigLocation);
    if (configHome.isEmpty())
        configHome = QDir::homePath() + QStringLiteral("/.config");
    return configHome + QStringLiteral("/kwinrulesrc");
}

bool isKdeSession()
{
    const QString desktop = qEnvironmentVariable("XDG_CURRENT_DESKTOP");
    for (const QString &part : desktop.split(QLatin1Char(':'))) {
        if (part.trimmed().compare(QStringLiteral("KDE"),
                                   Qt::CaseInsensitive) == 0)
            return true;
    }
    return !qEnvironmentVariable("KDE_FULL_SESSION").isEmpty();
}

bool hasKeepAboveRule(const QString &configPath, const QString &wmClass,
                      const QString &title, QString *error)
{
    const Loaded loaded = loadIni(configPath);
    if (!loaded.error.isEmpty()) {
        if (error)
            *error = loaded.error;
        return false;
    }
    for (const Match &match : findMatches(loaded.ini, wmClass, title)) {
        if (match.keepAbove && isListed(loaded.ini, match.ruleId))
            return true;
    }
    return false;
}

bool hasWindowRule(const QString &configPath, const QString &wmClass,
                   const QString &title, QString *error)
{
    const Loaded loaded = loadIni(configPath);
    if (!loaded.error.isEmpty()) {
        if (error)
            *error = loaded.error;
        return false;
    }
    bool keepAbove = false;
    bool noAcceptFocus = false;
    for (const Match &match : findMatches(loaded.ini, wmClass, title)) {
        if (!isListed(loaded.ini, match.ruleId))
            continue;
        keepAbove = keepAbove || match.keepAbove;
        noAcceptFocus = noAcceptFocus || match.noAcceptFocus;
    }
    return keepAbove && noAcceptFocus;
}

Result installKeepAboveRule(const QString &configPath, const QString &wmClass,
                            const QString &title)
{
    Result result;
    Loaded loaded = loadIni(configPath);
    if (!loaded.error.isEmpty()) {
        result.error = loaded.error;
        return result;
    }
    IniFile &ini = loaded.ini;
    const QList<Match> matches = findMatches(ini, wmClass, title);

    // Already effective? Keep-above and no-accept-focus may live in
    // the same rule (ours) or in separate rules (e.g. the user added
    // "Accept focus: No / Force" manually via the title bar). Either
    // way, touch nothing and do not add a duplicate.
    bool keepAboveEffective = false;
    bool noAcceptFocusEffective = false;
    bool userForcedAcceptFocus = false;
    QString effectiveRuleId;
    for (const Match &match : matches) {
        if (!isListed(ini, match.ruleId))
            continue;
        if (match.keepAbove) {
            keepAboveEffective = true;
            effectiveRuleId = match.ruleId;
        }
        noAcceptFocusEffective =
            noAcceptFocusEffective || match.noAcceptFocus;
        userForcedAcceptFocus =
            userForcedAcceptFocus || match.forcedAcceptFocus;
    }
    if (keepAboveEffective
        && (noAcceptFocusEffective || userForcedAcceptFocus)) {
        result.status = Status::AlreadyPresent;
        result.ruleId = effectiveRuleId;
        return result;
    }

    // A matching rule exists but is incomplete (missing keep-above,
    // missing acceptfocus=false, or not listed): fix it in place
    // instead of adding a duplicate. This is also the migration path
    // for rules registered before acceptfocus was included. Prefer a
    // rule we own; otherwise update the user's matching rule, adding
    // only the missing properties and leaving their other choices
    // (e.g. a non-Force aboverule) untouched.
    const Match *target = nullptr;
    for (const Match &match : matches) {
        if (match.owned) {
            target = &match;
            break;
        }
    }
    if (!target && !matches.isEmpty())
        target = &matches.first();
    if (target) {
        bool changed = false;
        if (target->owned || !target->keepAbove) {
            changed = ini.setValue(target->ruleId, QStringLiteral("above"),
                                   QStringLiteral("true")) || changed;
            changed = ini.setValue(target->ruleId,
                                   QStringLiteral("aboverule"),
                                   QStringLiteral("2")) || changed;
        }
        if (!userForcedAcceptFocus && !noAcceptFocusEffective) {
            changed = ini.setValue(target->ruleId,
                                   QStringLiteral("acceptfocus"),
                                   QStringLiteral("false")) || changed;
            changed = ini.setValue(target->ruleId,
                                   QStringLiteral("acceptfocusrule"),
                                   QStringLiteral("2")) || changed;
        }
        changed = ensureListed(ini, target->ruleId) || changed;
        result.ruleId = target->ruleId;
        if (!changed) {
            result.status = Status::AlreadyPresent;
            return result;
        }
        QString error;
        if (!writeIni(configPath, ini, loaded.fileNonEmpty, &error)) {
            result.error = error;
            return result;
        }
        result.status = Status::Updated;
        return result;
    }

    // Create a new rule. Order-only list format for a new file: the
    // target is Plasma 6.8, and including the legacy rules=/count=
    // keys risks KWin treating rules= as authoritative. Older Plasma
    // users can add the rule manually (README).
    QSet<QString> usedIds;
    for (const Section &section : ini.sections)
        usedIds.insert(section.name.toLower());
    QString ruleId;
    do {
        ruleId = QUuid::createUuid().toString(QUuid::WithoutBraces);
    } while (usedIds.contains(ruleId.toLower()));

    const bool blankFile = std::all_of(
        ini.lines.cbegin(), ini.lines.cend(),
        [](const QString &line) { return line.trimmed().isEmpty(); });
    if (blankFile) {
        // Brand-new (or empty) file: write it in one go, Order format.
        ini.lines = {QStringLiteral("[General]"),
                     QStringLiteral("Order=") + ruleId, QString()};
    } else if (!ini.lines.isEmpty() && !ini.lines.last().trimmed().isEmpty()) {
        ini.lines.append(QString());
    }
    ini.lines.append(QStringLiteral("[%1]").arg(ruleId));
    ini.lines.append(QStringLiteral("Description=") + descriptionMarker());
    ini.lines.append(QStringLiteral("wmclass=") + wmClass);
    ini.lines.append(QStringLiteral("wmclassmatch=1"));
    ini.lines.append(QStringLiteral("wmclasscomplete=false"));
    ini.lines.append(QStringLiteral("title=") + title);
    ini.lines.append(QStringLiteral("titlematch=2"));
    ini.lines.append(QStringLiteral("above=true"));
    ini.lines.append(QStringLiteral("aboverule=2"));
    // The OSK must never take keyboard focus from the target app.
    ini.lines.append(QStringLiteral("acceptfocus=false"));
    ini.lines.append(QStringLiteral("acceptfocusrule=2"));
    ini.parse();
    ensureListed(ini, ruleId);

    QString error;
    if (!writeIni(configPath, ini, loaded.fileNonEmpty, &error)) {
        result.error = error;
        return result;
    }
    result.status = Status::Installed;
    result.ruleId = ruleId;
    return result;
}

void requestKWinReconfigure(QObject *context,
                            std::function<void(bool, const QString &)> done)
{
    QDBusConnection bus = QDBusConnection::sessionBus();
    if (!bus.isConnected()) {
        done(false, QStringLiteral("セッションD-Busに接続できません"));
        return;
    }
    QDBusMessage message = QDBusMessage::createMethodCall(
        QStringLiteral("org.kde.KWin"), QStringLiteral("/KWin"),
        QStringLiteral("org.kde.KWin"), QStringLiteral("reconfigure"));
    QDBusPendingCall call = bus.asyncCall(message, 3000);
    auto *watcher = new QDBusPendingCallWatcher(call, context);
    QObject::connect(watcher, &QDBusPendingCallWatcher::finished, context,
                     [watcher, done = std::move(done)] {
                         const QDBusMessage reply = watcher->reply();
                         watcher->deleteLater();
                         if (reply.type() == QDBusMessage::ErrorMessage) {
                             done(false, reply.errorMessage());
                         } else {
                             done(true, QString());
                         }
                     });
}

} // namespace KWinRule
