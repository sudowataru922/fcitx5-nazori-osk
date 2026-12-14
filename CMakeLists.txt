cmake_minimum_required(VERSION 3.21)
project(KanaNazori VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
find_package(Qt6 6.5 REQUIRED COMPONENTS Quick DBus)
qt_standard_project_setup(REQUIRES 6.5)

qt_add_executable(kana-nazori main.cpp kwinrule.cpp kwinrule.h tracelog.cpp tracelog.h)
qt_add_qml_module(kana-nazori
    URI KanaNazori
    VERSION 1.0
    QML_FILES main.qml NazoriKey.qml NazoriLogic.js
)
target_link_libraries(kana-nazori PRIVATE Qt6::Quick Qt6::DBus)

find_package(Qt6 6.5 COMPONENTS Test)
if(Qt6Test_FOUND)
    enable_testing()
    qt_add_executable(kwin-rule-test tests/kwin-rule-test.cpp kwinrule.cpp kwinrule.h)
    target_link_libraries(kwin-rule-test PRIVATE Qt6::Test Qt6::DBus)
    add_test(NAME kwin-rule-test COMMAND kwin-rule-test)
    qt_add_executable(trace-log-test tests/trace-log-test.cpp tracelog.cpp tracelog.h)
    target_link_libraries(trace-log-test PRIVATE Qt6::Test)
    add_test(NAME trace-log-test COMMAND trace-log-test)
endif()
install(TARGETS kana-nazori RUNTIME DESTINATION bin)
install(CODE [[
    set(_desktop_dir "$ENV{DESTDIR}${CMAKE_INSTALL_PREFIX}/share/applications")
    file(MAKE_DIRECTORY "${_desktop_dir}")
    file(WRITE "${_desktop_dir}/kana-nazori.desktop"
"[Desktop Entry]\nType=Application\nName=なぞり入力\nName[en]=Kana Nazori\nComment=QWERTYなぞり入力OSK\nExec=${CMAKE_INSTALL_PREFIX}/bin/kana-nazori\nIcon=kana-nazori\nTerminal=false\nCategories=Utility;Accessibility;\nKeywords=japanese;romaji;keyboard;osk;fcitx;glide;\nX-KDE-StartupNotify=false\n")
]])
install(FILES packaging/kana-nazori.svg DESTINATION share/icons/hicolor/scalable/apps)
