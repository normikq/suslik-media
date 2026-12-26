import QtQuick

// Навигация и профиль. Категории находятся над сеткой медиатеки.
Item {
    id: side
    // 0 — главная, 1 — моя медиатека, 2 — поиск раздач, 3 — magnet / торрент, 4 — вместе, 5 — мои загрузки
    property int tab: 0
    property int downloadCount: 0
    property var glowTab: -1          // сюда только что прилетел постер
    signal select(int tab)
    signal chooseCategory(int c)
    signal settings()
    signal recapRequested()
    signal logout()

    property bool collapsed: Ui.setting("sidebar_collapsed") === "1"
    readonly property int expandedWidth: 230
    readonly property int collapsedWidth: 76
    property real expansion: collapsed ? 0 : 1
    Behavior on expansion { NumberAnimation { duration: Theme.simple ? 0 : 150; easing.type: Easing.InOutCubic } }
    readonly property real labelOpacity: Math.max(0, Math.min(1, (expansion - 0.58) / 0.36))
    width: collapsedWidth + (expandedWidth - collapsedWidth) * expansion
    clip: true

    component SideLink: NavItem {
        height: 40 - 4 * side.expansion
        iconInset: 17 - 5 * side.expansion
        labelOpacity: side.labelOpacity
        expandedWidth: width + side.expandedWidth - side.width
    }

    Rectangle {
        anchors.fill: parent
        color: "#101218"
        Rectangle { anchors.right: parent.right; width: 1; height: parent.height; color: "#242630" }
    }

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
        anchors.fill: parent

        Item {
            id: brand
            width: parent.width; height: 92 - 21 * side.expansion
            Item {
                id: mark
                x: (side.collapsedWidth - width) / 2 - 3 * side.expansion
                y: 10 + 6 * side.expansion
                width: 40; height: 40
                Image { anchors.fill: parent; source: "qrc:/res/icons/brand-mark.png"; sourceSize: Qt.size(92, 92); smooth: true; mipmap: true }
            }
            Text {
                anchors { left: mark.right; leftMargin: 6; verticalCenter: mark.verticalCenter }
                opacity: side.labelOpacity
                visible: opacity > 0
                text: "Suslik Media"
                color: Theme.text
                font.family: Theme.unbounded; font.weight: Font.Bold; font.pixelSize: 15
            }
            Btn {
                id: fold
                anchors { right: parent.right; rightMargin: 16 - 8 * side.expansion }
                y: 52 - 37 * side.expansion
                width: 44; height: 34 + 8 * side.expansion
                hoverUp: 1
                Accessible.role: Accessible.Button
                Accessible.name: side.collapsed ? "Развернуть панель" : "Свернуть панель"
                Accessible.onPressAction: clicked()
                Icon {
                    anchors.centerIn: parent
                    name: "chevronLeft"; size: 13
                    rotation: 180 * (1 - side.expansion)
                    color: fold.hovered ? "white" : Theme.muted
                }
                onClicked: { side.collapsed = !side.collapsed; Ui.setSetting("sidebar_collapsed", side.collapsed ? "1" : "") }
            }
            Rectangle { anchors.bottom: parent.bottom; width: parent.width; height: 1; color: "#242630" }
        }

        Flickable {
            id: navScroll
            anchors { top: brand.bottom; topMargin: 4; bottom: bottomBox.top; bottomMargin: 8 }
            width: parent.width
            contentHeight: nav.height + 16
            clip: true
            boundsBehavior: Flickable.StopAtBounds
            Column {
                id: nav
                x: 12
                y: 8
                width: navScroll.width - 24
                spacing: 8 - side.expansion
                SideLink {
                    id: homeItem
                    width: parent.width; icon: "home"
                    text: Ui.tx("sidebar.glavnaya"); active: side.inLibrary; glowing: side.glowTab === 0
                    enabled_: !side.guest; note: side.lockNote
                    onClicked: { if (side.inLibrary) side.chooseCategory(0); side.select(0) }
                }
                SideLink {
                    id: mineItem
                    width: parent.width; icon: "bookmark"
                    text: Ui.tx("sidebar.moya_mediateka"); active: side.inMine; glowing: side.glowTab === 1
                    enabled_: !side.guest; note: side.lockNote
                    onClicked: { if (side.inMine) side.chooseCategory(0); side.select(1) }
                }
                SideLink {
                    width: parent.width; icon: "people"
                    text: Ui.tx("party.smotret_vmeste"); active: side.tab === 4
                    note: party.inRoom ? Ui.tx("sidebar.v_komnate_n", { n: Math.max(1, party.memberCount) }) : ""
                    onClicked: side.select(4)
                }
                Item {
                    width: parent.width
                    height: 12 + 14 * side.expansion
                    Text {
                        x: 10
                        anchors.verticalCenter: parent.verticalCenter
                        opacity: side.labelOpacity
                        visible: opacity > 0
                        text: Ui.tx("sidebar.torrents")
                        color: Theme.dim
                        font.family: Theme.onest
                        font.pixelSize: 10
                        font.letterSpacing: 0.8
                    }
                }
                SideLink {
                    width: parent.width; icon: "search"
                    text: Ui.tx("search.poisk_razdach"); active: side.tab === 2
                    onClicked: side.select(2)
                }
                SideLink {
                    width: parent.width; icon: "link"
                    text: Ui.tx("search.magnet_torrent"); active: side.tab === 3
                    onClicked: side.select(3)
                }
                SideLink {
                    width: parent.width; icon: "download"
                    text: Ui.tx("downloads.title"); active: side.tab === 5
                    badgeCount: side.downloadCount
                    enabled_: !side.guest; note: side.lockNote
                    onClicked: side.select(5)
                }
            }
        }

        Column {
            id: bottomBox
            anchors.bottom: parent.bottom
            width: parent.width
            spacing: 8 - side.expansion
            SideLink {
                x: 12; width: parent.width - 24; icon: "sparkles"
                visible: recap.available && !side.guest
                text: Ui.tx("recap.entry")
                onClicked: side.recapRequested()
            }
            SideLink {
                x: 12; width: parent.width - 24; icon: "gear"
                text: Ui.tx("sidebar.nastroyki")
                onClicked: side.settings()
            }
            UpdateButton { x: 18 } // только когда на сервере есть новее
            Rectangle { width: parent.width; height: 1; color: "#23232F" }
            ProfileCard {
                x: 12; width: parent.width - 24
                expansion: side.expansion
                labelOpacity: side.labelOpacity
                onLogout: side.logout()
            }
        }
    }
}
