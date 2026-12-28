import QtQuick

// «Совместный просмотр» (party/TogetherView.kt): создать комнату, войти по коду, открыть фильм комнаты.
// Гость ничего не выбирает: фильм ведущего открывается сам (PartyFollow), «Смотреть вместе» — открыть его снова.
Item {
    id: v
    signal library()                          // к медиатеке (ведущий выбирает фильм)
    signal playRequested(var magnetId, string path)
    signal watchTogether()

    Flickable {
        id: flick
        anchors.fill: parent
        contentHeight: content.height + 56
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        flickableDirection: Flickable.VerticalFlick
        WheelHandler {
            acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
            onWheel: (ev) => {
                const dy = ev.pixelDelta.y !== 0 ? ev.pixelDelta.y : ev.angleDelta.y / 120 * 110
                flick.contentY = Math.max(0, Math.min(flick.contentHeight - flick.height, flick.contentY - dy))
            }
        }

        Column {
            id: content
            x: 28; y: 28
            width: flick.width - 56

            Text {
                visible: !party.inRoom
                text: Ui.tx("party.sovmestnyy_prosmotr")
                color: Theme.text
                font.family: Theme.unbounded; font.weight: Font.Medium; font.pixelSize: 22
            }
            Text {
                visible: !party.inRoom
                width: parent.width
                topPadding: 4; bottomPadding: 16
                text: Ui.tx("party.odin_film_odna_pauza")
                color: Theme.muted; wrapMode: Text.WordWrap
                font.family: Theme.onest; font.pixelSize: 14
            }

            // ---- не в комнате: создать или войти ----
            Column {
                visible: !party.inRoom
                width: parent.width
                Text {
                    visible: party.notice !== ""
                    width: parent.width
                    bottomPadding: 12
                    text: party.notice
                    color: "#F2B84B"; wrapMode: Text.WordWrap
                    font.family: Theme.onest; font.pixelSize: 14
                }
                Row {
                    width: parent.width
                    spacing: 14
                    Panel {
                        id: createPanel
                        width: (parent.width - 14) / 2
                        height: Math.max(implicitHeight, joinPanel.implicitHeight)
                        Heading { text: Ui.tx("party.novaya_komnata") }
                        Hint { text: Ui.tx("party.sozdayte_komnatu") }
                        LampButton {
                            width: parent.width; height: 44
                            text: party.busy ? Ui.tx("party.sozdaem") : Ui.tx("party.sozdat_komnatu")
                            enabled_: !party.busy
                            onClicked: party.create()
                        }
                    }
                    Panel {
                        id: joinPanel
                        width: (parent.width - 14) / 2
                        height: Math.max(implicitHeight, createPanel.implicitHeight)
                        Heading { text: Ui.tx("party.voyti_po_kodu") }
                        Hint { text: Ui.tx("party.kod_prishlet") }
                        Field {
                            id: codeField
                            width: parent.width
                            placeholder: Ui.tx("party.kod_komnaty")
                            onAccepted: if (text.trim() !== "") party.join(text)
                        }
                        Item { width: 1; height: 10 }
                        OutlineButton {
                            width: parent.width; height: 44
                            text: party.busy ? Ui.tx("party.vhodim") : Ui.tx("party.voyti")
                            onClicked: if (codeField.text.trim() !== "") party.join(codeField.text)
                        }
                    }
                }
            }

            TogetherRoom {
                visible: party.inRoom
                width: parent.width
                onLibrary: v.library()
                onPlayRequested: (magnetId, path) => v.playRequested(magnetId, path)
                onWatchTogether: v.watchTogether()
            }

            Text {
                visible: party.error !== ""
                width: parent.width
                topPadding: 12
                text: party.error
                color: Theme.bad; wrapMode: Text.WordWrap
                font.family: Theme.onest; font.pixelSize: 14
            }
        }
    }

    component Heading: Text {
        color: Theme.text
        font.family: Theme.unbounded; font.weight: Font.Medium; font.pixelSize: 17
    }
    component Hint: Text {
        width: parent ? parent.width : 0
        topPadding: 4; bottomPadding: 14
        color: Theme.muted; wrapMode: Text.WordWrap
        font.family: Theme.onest; font.pixelSize: 14
    }
}
