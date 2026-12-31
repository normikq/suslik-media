import QtQuick

Item {
    id: artwork
    Accessible.ignored: true

    Item {
        width: 540; height: 480
        anchors.centerIn: parent
        scale: Math.min(artwork.width / width, artwork.height / height)

        Canvas {
            anchors.fill: parent
            onPaint: {
                const ctx = getContext("2d")
                ctx.clearRect(0, 0, width, height)
                function glow(x, y, radius, center, edge) {
                    const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius)
                    gradient.addColorStop(0, center)
                    gradient.addColorStop(0.52, edge)
                    gradient.addColorStop(1, "transparent")
                    ctx.fillStyle = gradient
                    ctx.fillRect(x - radius, y - radius, 2 * radius, 2 * radius)
                }
                glow(194, 214, 200, "rgba(110, 63, 180, 0.62)", "rgba(82, 45, 136, 0.30)")
                glow(368, 269, 166, "rgba(61, 110, 180, 0.56)", "rgba(42, 75, 135, 0.25)")
                glow(107, 120, 11, "rgba(163, 135, 249, 0.55)", "rgba(63, 99, 224, 0.26)")
                glow(449, 98, 9, "rgba(112, 186, 232, 0.48)", "rgba(57, 94, 160, 0.20)")
                glow(492, 316, 12, "rgba(133, 125, 234, 0.54)", "rgba(63, 91, 187, 0.27)")
                glow(300, 418, 10, "rgba(172, 120, 240, 0.60)", "rgba(79, 56, 188, 0.25)")
                glow(62, 289, 8, "rgba(117, 169, 233, 0.48)", "rgba(49, 76, 128, 0.22)")
            }
        }

        Item {
            id: scene
            x: 69; y: 80
            width: 396; height: 320
            rotation: 9

            Rectangle {
                x: 2; y: 11
                width: parent.width; height: parent.height
                radius: 22
                color: "#74070911"
            }
            Rectangle {
                anchors.fill: parent
                radius: 20
                border.color: "#7A7784AC"
                gradient: Gradient {
                    GradientStop { position: 0; color: "#34344E" }
                    GradientStop { position: 1; color: "#263349" }
                }
            }
            Rectangle {
                anchors.fill: parent; anchors.margins: 7
                radius: 14
                color: "#131620"
                border.color: "#1CFFFFFF"
            }

            Row {
                x: 22; y: 17
                spacing: 6
                Image {
                    width: 22; height: 22
                    source: "qrc:/res/icons/brand-mark.png"
                    sourceSize: Qt.size(48, 48)
                    mipmap: true
                }
                Caption {
                    anchors.verticalCenter: parent.verticalCenter
                    text: "Suslik Media"
                    font.pixelSize: 12; font.weight: Font.DemiBold
                }
            }

            Rectangle {
                x: 17; y: 49
                width: parent.width - 34; height: 205
                radius: 10
                color: "#31354D"
                RoundedImage {
                    anchors.fill: parent
                    radius: 10
                    source: "qrc:/res/artwork/login-still.jpg"
                    fadeIn: false
                }
                Rectangle {
                    anchors { left: parent.left; right: parent.right; bottom: parent.bottom }
                    height: 92
                    radius: 9
                    gradient: Gradient {
                        GradientStop { position: 0; color: "#00101017" }
                        GradientStop { position: 1; color: "#F0101017" }
                    }
                }
                Caption {
                    x: 15; y: 147
                    text: Ui.tx("login.preview_film")
                    font.pixelSize: 17; font.weight: Font.DemiBold
                }
                Rectangle {
                    x: 16; y: 179
                    width: parent.width - 32; height: 3
                    radius: 2; color: "#5B6074"
                    Rectangle { width: parent.width * 0.39; height: parent.height; radius: 2; color: "#AA96FF" }
                    Rectangle { x: parent.width * 0.39 - 4; y: -2.5; width: 8; height: 8; radius: 4; color: Theme.text }
                }
                Caption { x: 16; y: 185; text: "37:42"; font.pixelSize: 9; color: "#D6D6E4" }
                Caption { anchors.right: parent.right; anchors.rightMargin: 16; y: 185; text: "1:36:40"; font.pixelSize: 9; color: "#D6D6E4" }
            }

            Row {
                anchors { horizontalCenter: parent.horizontalCenter; bottom: parent.bottom; bottomMargin: 19 }
                spacing: 14
                PlayerIcon { anchors.verticalCenter: parent.verticalCenter; name: "prev"; size: 12; color: Theme.muted }
                Rectangle {
                    width: 29; height: 29; radius: 15
                    color: "#7761D1"
                    Row {
                        anchors.centerIn: parent
                        spacing: 3
                        Rectangle { width: 3; height: 11; radius: 1.5; color: Theme.text }
                        Rectangle { width: 3; height: 11; radius: 1.5; color: Theme.text }
                    }
                }
                PlayerIcon { anchors.verticalCenter: parent.verticalCenter; name: "next"; size: 12; color: Theme.muted }
            }
            Row {
                anchors { right: parent.right; rightMargin: 27; bottom: parent.bottom; bottomMargin: 27 }
                spacing: 12
                PlayerIcon { name: "volume"; size: 13; color: Theme.muted }
                PlayerIcon { name: "full"; size: 13; color: Theme.muted }
            }

            FloatingCard {
                x: 234; y: -24
                width: 120; height: 55
                rotation: -3
                Caption { x: 13; y: 8; text: Ui.tx("party.kod_komnaty"); font.pixelSize: 11; color: "#C2C5DC" }
                Caption { x: 13; y: 24; text: "875-261"; font.pixelSize: 19; font.weight: Font.Bold }
            }

            FloatingCard {
                x: 315; y: 115
                width: 147; height: 108
                rotation: -3
                Row {
                    x: 13; y: 11; spacing: 7
                    Icon { size: 13; name: "people"; color: "#C1B5F8"; anchors.verticalCenter: parent.verticalCenter }
                    Caption { text: Ui.tx("login.preview_people"); font.pixelSize: 12; font.weight: Font.DemiBold }
                }
                Person { x: 12; y: 34; nickname: Ui.tx("login.preview_host"); initials: "Л"; tint: "#675293" }
                Person { x: 12; y: 69; nickname: Ui.tx("login.preview_guest"); initials: "М"; tint: "#3D6489" }
            }

            FloatingCard {
                x: -27; y: 266
                width: 188; height: 51
                rotation: -4
                Rectangle {
                    x: 10; y: 9; width: 33; height: 33; radius: 9
                    color: "#524277"
                    Icon { anchors.centerIn: parent; name: "list"; size: 16; color: "#DDD2FF" }
                }
                Caption { x: 52; y: 10; text: Ui.tx("login.preview_queue"); font.pixelSize: 12; font.weight: Font.DemiBold }
                Caption { x: 52; y: 26; text: Ui.tx("login.preview_queue_count"); font.pixelSize: 11; color: "#C2C5DC" }
            }
        }
    }

    component Caption: Text {
        color: Theme.text
        font.family: Theme.onest
        font.pixelSize: 14
    }

    component FloatingCard: Rectangle {
        radius: 12
        border.color: "#646486"
        gradient: Gradient {
            GradientStop { position: 0; color: "#37334D" }
            GradientStop { position: 1; color: "#282C41" }
        }
    }

    component Person: Row {
        id: person
        required property string nickname
        required property string initials
        required property color tint
        spacing: 8
        Rectangle {
            width: 28; height: 28; radius: 14
            color: person.tint
            border.color: "#51FFFFFF"
            Caption { anchors.centerIn: parent; text: person.initials; font.pixelSize: 13; font.weight: Font.DemiBold }
            Rectangle {
                x: 20; y: 20
                width: 9; height: 9; radius: 5
                color: Theme.ok
                border.color: "#292D43"
            }
        }
        Caption { anchors.verticalCenter: parent.verticalCenter; text: person.nickname; font.pixelSize: 13 }
    }
}
