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
    readonly property int expandedWidth: 224
    readonly property int collapsedWidth: 76
    property real expansion: collapsed ? 0 : 1
    Behavior on expansion { NumberAnimation { duration: Theme.simple ? 0 : 150; easing.type: Easing.InOutCubic } }
    readonly property real labelOpacity: Math.max(0, Math.min(1, (expansion - 0.58) / 0.36))
    width: collapsedWidth + (expandedWidth - collapsedWidth) * expansion
    clip: true

    component SideLink: NavItem {
        labelOpacity: side.labelOpacity
        expandedWidth: width + side.expandedWidth - side.width
    }

    Rectangle {
        anchors { fill: parent; leftMargin: 6; rightMargin: 6; bottomMargin: -10 }
        radius: 11
        color: "#14141D"
        border.color: "#262633"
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
        anchors { fill: parent; topMargin: 12; bottomMargin: 8 }

        Item {
            id: brand
            width: parent.width; height: 54
            Item {
                id: mark
                x: 15; width: 44; height: 44
                anchors.verticalCenter: parent.verticalCenter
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
        }

        Flickable {
            id: navScroll
            anchors { top: brand.bottom; topMargin: 7; bottom: bottomBox.top; bottomMargin: 8 }
            width: parent.width
            contentHeight: nav.height + 16
            clip: true
            boundsBehavior: Flickable.StopAtBounds
            Column {
                id: nav
                x: 16
                y: 8
                width: navScroll.width - 32
                spacing: 4
                SideLink {
                    id: homeItem
                    width: parent.width; icon: "home"
                    text: Ui.tx("sidebar.glavnaya"); active: side.inLibrary; glowing: side.glowTab === 0
                    enabled_: !side.guest; note: side.lockNote
                    onClicked: { if (side.inLibrary) side.chooseCategory(0); side.select(0) }
                }
                SideLink {
                    id: mineItem
                    width: parent.width; icon: "bookmark"; iconFilled: true
                    text: Ui.tx("sidebar.moya_mediateka"); active: side.inMine; glowing: side.glowTab === 1
                    enabled_: !side.guest; note: side.lockNote
                    onClicked: { if (side.inMine) side.chooseCategory(0); side.select(1) }
                }
                SideLink {
                    width: parent.width; icon: "people"; iconFilled: true
                    text: Ui.tx("party.smotret_vmeste"); active: side.tab === 4
                    note: party.inRoom ? Ui.tx("sidebar.v_komnate_n", { n: Math.max(1, party.memberCount) }) : ""
                    onClicked: side.select(4)
                }
                Item {
                    width: parent.width
                    height: 14 + 16 * side.expansion
                    Text {
                        id: torrentsLabel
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
                    Rectangle {
                        anchors {
                            left: parent.left
                            leftMargin: 10 + (torrentsLabel.width + 9) * Math.min(1, 2 * side.expansion)
                            right: parent.right
                            rightMargin: 10
                            verticalCenter: parent.verticalCenter
                        }
                        height: 1
                        color: "#23232F"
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
            spacing: 9
            SideLink {
                x: 18; width: parent.width - 36; height: implicitHeight + 13 * side.expansion; icon: "sparkles"
                visible: recap.available && !side.guest
                text: Ui.tx("recap.entry")
                note: recap.latestYear > 0 ? recap.latestYear + " · " + Ui.tx("recap.open") : Ui.tx("recap.open")
                featured: true
                onClicked: side.recapRequested()
            }
            SideLink {
                x: 16; width: parent.width - 32; icon: "gear"; iconFilled: true
                text: Ui.tx("sidebar.nastroyki")
                onClicked: side.settings()
            }
            UpdateButton { x: 18 } // только когда на сервере есть новее
            Rectangle { x: 7; width: parent.width - 14; height: 1; color: "#23232F" }
            ProfileCard {
                x: 16; width: parent.width - 32
                expandedWidth: side.expandedWidth - 32
                expansion: side.expansion
                labelOpacity: side.labelOpacity
                onLogout: side.logout()
            }
            // свернуть / развернуть: стрелка показывает, куда уедет панель
            Btn {
                id: fold
                x: 16; width: parent.width - 32; height: 38
                hoverUp: 1
                Rectangle { anchors.fill: parent; radius: 12; color: fold.hovered ? "#0FFFFFFF" : "transparent" }
                Icon {
                    anchors.centerIn: parent
                    size: 12
                    name: "chevronLeft"
                    rotation: 180 * (1 - side.expansion)
                    color: fold.hovered ? "white" : Theme.muted
                }
                onClicked: { side.collapsed = !side.collapsed; Ui.setSetting("sidebar_collapsed", side.collapsed ? "1" : "") }
            }
        }
    }
}
