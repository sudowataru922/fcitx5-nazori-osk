#pragma once

#include <QString>
#include <functional>

class QObject;

// Registration of a KWin window rule that forces this app's window to
// stay above others ("keep above") and to never accept keyboard focus
// (acceptfocus=false, forced), so focus stays in the target app. Qt's
// WindowStaysOnTopHint is ignored by KWin on Wayland, so the rule in
// kwinrulesrc is what actually works.
//
// The INI manipulation preserves the existing file as much as practical:
// comments, section order and other rules are kept, and the rule-list
// format found in the file is respected. Plasma 6.8 lists rules in
// [General] Order=...; older Plasma used rules=...+count=N. Writing a
// non-empty rules= into a file that uses Order can make KWin drop the
// other rules, so when Order exists we update only Order and never
// populate rules=. A brand-new file is written in the Order format
// (target: Plasma 6.8); see README for older Plasma.
namespace KWinRule {

enum class Status {
    AlreadyPresent, // effective rule(s) exist; file untouched
    Installed,      // a new rule section was added
    Updated,        // an existing matching rule was fixed in place
    Error,
};

struct Result {
    Status status = Status::Error;
    QString error;  // Japanese, user-facing; empty unless Error
    QString ruleId; // section name of the matching/new rule, if any
    bool ok() const { return status != Status::Error; }
    bool changed() const {
        return status == Status::Installed || status == Status::Updated;
    }
};

// Marker written to the rule's Description so later runs (and the user
// in System Settings) can tell which rule is ours.
inline const QString &descriptionMarker()
{
    static const QString marker = QStringLiteral("なぞり入力: 常に最前面 (Kana Nazori)");
    return marker;
}

// $XDG_CONFIG_HOME/kwinrulesrc (or ~/.config/kwinrulesrc).
QString defaultConfigPath();

// True when running under a KDE session.
bool isKdeSession();

// Whether an effective keep-above rule for wmClass/title already exists
// in the file at configPath. A rule created manually by the user counts:
// title match + above=true is enough, even if wmclass differs (the app
// id may have changed). Read-only; never modifies the file.
bool hasKeepAboveRule(const QString &configPath, const QString &wmClass,
                      const QString &title, QString *error = nullptr);

// Whether both halves of the window rule are effective: keep-above and
// acceptfocus=false (forced). They may live in separate rules, e.g. a
// manual "Accept focus: No / Force" rule next to our keep-above rule.
// Read-only; never modifies the file.
bool hasWindowRule(const QString &configPath, const QString &wmClass,
                   const QString &title, QString *error = nullptr);

// Ensure the window rule (keep-above + acceptfocus=false forced)
// exists, creating or updating it as needed. A matching rule that
// predates the acceptfocus property is migrated in place; a manual
// acceptfocus rule is respected and never duplicated, as is an
// explicit user choice to force acceptfocus=true. Existing rules are
// never deleted. When an existing non-empty file is
// modified, a one-time backup is copied to
// "<configPath>.kana-nazori.bak" (only if that backup does not exist yet).
Result installKeepAboveRule(const QString &configPath, const QString &wmClass,
                            const QString &title);

// Ask KWin to reload its configuration (session D-Bus
// org.kde.KWin /KWin reconfigure), asynchronously. done(ok, error) is
// called on context's thread; failure is not fatal — the written rule
// applies from the next login at the latest.
void requestKWinReconfigure(QObject *context,
                            std::function<void(bool, const QString &)> done);

} // namespace KWinRule
