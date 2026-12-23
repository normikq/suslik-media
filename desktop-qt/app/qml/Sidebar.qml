import QtQuick

// Навигация и профиль. Категории находятся над сеткой медиатеки.
Rectangle {
    id: side
    // 0 — главная, 1 — моя медиатека, 2 — поиск раздач, 3 — magnet / торрент, 4 — совместный просмотр
    property int tab: 0
    property var glowTab: -1          // сюда только что прилетел постер
    signal select(int tab)
    signal chooseCategory(int c)
    signal settings()
    signal logout()

    property bool collapsed: Ui.setting("sidebar_collapsed") === "1"
    readonly property bool expanded: !collapsed
    width: collapsed ? 76 : 248
    Behavior on width { NumberAnimation { duration: 300; easing.type: Easing.BezierSpline; easing.bezierCurve: Theme.ease } }
    color: Theme.glassSide
    clip: true

    Rectangle { anchors.right: parent.right; width: 1; height: parent.height; color: "#14FFFFFF" }

    /// Где пункт раздела в окне (туда летит постер); null — не виден.
    function navRect(t) {
        const it = t === 0 ? homeItem : t === 1 ? mineItem : null
        return it ? it.mapToItem(null, 0, 0, it.width, it.height) : null
    }
    /// Постер приземлился: короткая вспышка пункта.
    function land(t) { glowTab = t; glowOff.restart() }
    Timer { id: glowOff; interval: 650; onTriggered: side.glowTab = -1 }

    // гость комнаты «Вместе» смотрит фильм комнаты: медиатека закрыта, пока он не выйдет из неё
    readonly property bool guest: party.guest
    readonly property string lockNote: guest ? Ui.tx("sidebar.vy_v_komnate") : ""
    readonly property bool inLibrary: tab === 0
    readonly property bool inMine: tab === 1

    Item {
        anchors { fill: parent; leftMargin: 14; rightMargin: 14; topMargin: 18; bottomMargin: 18 }

        Item {
            id: brand
            width: parent.width; height: 52
            Item {
                id: mark
                x: 1; width: 46; height: 46
                anchors.verticalCenter: parent.verticalCenter
                Image { anchors.fill: parent; source: "qrc:/res/icons/brand-mark.png"; sourceSize: Qt.size(92, 92); smooth: true; mipmap: true }
            }
            Text {
                anchors { left: mark.right; leftMargin: 10; verticalCenter: mark.verticalCenter }
                visible: side.expanded
                text: "Suslik Media"
                color: Theme.text
                font.family: Theme.unbounded; font.weight: Font.Bold; font.pixelSize: 17
            }
        }

        Flickable {
            id: navScroll
            anchors { top: brand.bottom; topMargin: 22; bottom: bottomBox.top; bottomMargin: 8 }
            width: parent.width
            contentHeight: nav.height
            clip: true
            boundsBehavior: Flickable.StopAtBounds
            Column {
                id: nav
                width: parent.width
                spacing: 4
                SectionTitle { text: Ui.tx("sidebar.kollektsiya") }
                NavItem {
                    id: homeItem
                    width: parent.width; expanded: side.expanded; icon: "home"
                    text: Ui.tx("sidebar.glavnaya"); active: side.inLibrary; glowing: side.glowTab === 0
                    enabled_: !side.guest; note: side.lockNote
                    onClicked: { if (side.inLibrary) side.chooseCategory(0); side.select(0) }
                }
                NavItem {
                    id: mineItem
                    width: parent.width; expanded: side.expanded; icon: "bookmark"; iconFilled: true
                    text: Ui.tx("sidebar.moya_mediateka"); active: side.inMine; glowing: side.glowTab === 1
                    enabled_: !side.guest; note: side.lockNote
                    onClicked: { if (side.inMine) side.chooseCategory(0); side.select(1) }
                }
                NavItem {
                    width: parent.width; expanded: side.expanded; icon: "search"
                    text: Ui.tx("search.poisk_razdach"); active: side.tab === 2
                    onClicked: side.select(2)
                }
                NavItem {
                    width: parent.width; expanded: side.expanded; icon: "link"
                    text: Ui.tx("search.magnet_torrent"); active: side.tab === 3
                    onClicked: side.select(3)
                }
                NavItem {
                    width: parent.width; expanded: side.expanded; icon: "people"
                    text: Ui.tx("party.smotret_vmeste"); active: side.tab === 4
                    note: party.inRoom ? Ui.tx("sidebar.v_komnate_n", { n: Math.max(1, party.memberCount) }) : ""
                    onClicked: side.select(4)
                }
            }
        }

        Column {
            id: bottomBox
            anchors.bottom: parent.bottom
            width: parent.width
            spacing: 10
            NavItem {
                width: parent.width; expanded: side.expanded; icon: "gear"
                text: Ui.tx("sidebar.nastroyki")
                onClicked: side.settings()
            }
            UpdateButton { } // только когда на сервере есть новее
            ProfileCard { width: parent.width; expanded: side.expanded; onLogout: side.logout() }
            // свернуть / развернуть: стрелка показывает, куда уедет панель
            Btn {
                id: fold
                width: parent.width; height: 32
                hoverUp: 1
                Rectangle { anchors.fill: parent; radius: 12; color: fold.hovered ? "#0FFFFFFF" : "transparent" }
                Icon { anchors.centerIn: parent; size: 14; name: side.collapsed ? "chevronRight" : "chevronLeft"; color: fold.hovered ? "white" : Theme.muted }
                onClicked: { side.collapsed = !side.collapsed; Ui.setSetting("sidebar_collapsed", side.collapsed ? "1" : "") }
            }
        }
    }

    // У свёрнутой панели остаётся только линия.
    component SectionTitle: Column {
        property string text
        width: nav.width
        topPadding: 6
        Rectangle { width: parent.width; height: 1; color: "#1AFFFFFF" }
        Item {
            width: parent.width; height: side.expanded ? 30 : 8
            Behavior on height { NumberAnimation { duration: 220 } }
            Text {
                visible: side.expanded
                x: 15; y: 8
                text: parent.parent.text.toUpperCase()
                color: Theme.muted
                font.family: Theme.onest; font.weight: Font.DemiBold; font.pixelSize: 11; font.letterSpacing: 1.4
            }
        }
    }
}
