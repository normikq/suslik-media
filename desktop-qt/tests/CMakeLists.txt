# Тесты ядра (Qt Test) — те же случаи, что в android/core/src/test. Запуск: ctest --output-on-failure
find_package(Qt6 REQUIRED COMPONENTS Test)

function(sm_test name)
  add_executable(${name} ${name}.cpp)
  target_link_libraries(${name} PRIVATE suslik_core Qt6::Test)
  if(MSVC)
    target_compile_options(${name} PRIVATE /utf-8)
  endif()
  add_test(NAME ${name} COMMAND ${name})
endfunction()

sm_test(SiteAddressTest)
sm_test(MirrorLinkTest)
sm_test(CoreTest)
sm_test(ModelTest)
sm_test(SeriesGroupingTest)
sm_test(AuthTest)
sm_test(WatchSyncTest)
sm_test(StoreTest)
sm_test(ApiClientTest)
sm_test(CloudSyncTest)
sm_test(MarkersDetectorTest)
sm_test(CustomAudioTest)
sm_test(TorrentInspectorTest)
sm_test(PlaybackSupervisorTest)
sm_test(BurstProxyTest)
sm_test(SearchTest)
sm_test(PartyTest)
sm_test(TrackersTest)
sm_test(SafetyTest)

if(SM_BUILD_APP)
  foreach(model HistoryModel RatingsModel)
    sm_test(${model}Test)
    target_include_directories(${model}Test PRIVATE ../app/src)
    target_sources(${model}Test PRIVATE ../app/src/${model}.cpp ../app/src/WatchListModel.cpp)
  endforeach()

  find_package(Qt6 REQUIRED COMPONENTS Gui)
  target_sources(RatingsModelTest PRIVATE ../app/src/Library.cpp ../app/src/AppDir.cpp ../app/src/AudioAttach.cpp)
  target_link_libraries(RatingsModelTest PRIVATE Qt6::Gui)

  sm_test(RecapModelTest)
  target_include_directories(RecapModelTest PRIVATE ../app/src)
  target_sources(RecapModelTest PRIVATE ../app/src/RecapModel.cpp ../app/src/Library.cpp
                                        ../app/src/AppDir.cpp ../app/src/AudioAttach.cpp)
  target_link_libraries(RecapModelTest PRIVATE Qt6::Gui)
  set_tests_properties(RecapModelTest PROPERTIES ENVIRONMENT "QT_QPA_PLATFORM=offscreen")

  sm_test(LibraryPosterTest)
  target_include_directories(LibraryPosterTest PRIVATE ../app/src)
  target_sources(LibraryPosterTest PRIVATE ../app/src/Library.cpp ../app/src/LibraryPage.cpp ../app/src/AppDir.cpp ../app/src/AudioAttach.cpp)
  target_link_libraries(LibraryPosterTest PRIVATE Qt6::Gui)

  sm_test(DownloadsModelTest)
  target_include_directories(DownloadsModelTest PRIVATE ../app/src)
  target_sources(DownloadsModelTest PRIVATE ../app/src/DownloadsModel.cpp ../app/src/Library.cpp
                                            ../app/src/LibraryPage.cpp ../app/src/AppDir.cpp ../app/src/AudioAttach.cpp)
  target_link_libraries(DownloadsModelTest PRIVATE Qt6::Gui)
  set_tests_properties(DownloadsModelTest PROPERTIES ENVIRONMENT "QT_QPA_PLATFORM=offscreen")

  find_package(Qt6 REQUIRED COMPONENTS WebSockets)
  sm_test(PlayerPlaylistTest)
  target_include_directories(PlayerPlaylistTest PRIVATE ../app/src ../third_party)
  target_sources(PlayerPlaylistTest PRIVATE
    ../app/src/AppDir.cpp ../app/src/AudioAttach.cpp ../app/src/Library.cpp
    ../app/src/PlayModel.cpp ../app/src/Settings.cpp ../app/src/Updater.cpp
    ../app/src/party/Party.cpp ../app/src/party/PartySync.cpp
    ../app/src/player/Mpv.cpp ../app/src/player/MpvEngine.cpp ../app/src/player/PlayerLog.cpp
    ../app/src/player/PlayerModel.cpp ../app/src/player/PlayerParty.cpp ../app/src/player/Reserve.cpp
    ../app/src/trackers/BrowserBridge.cpp ../app/src/trackers/RuTrackerClient.cpp
    ../app/src/trackers/KinozalClient.cpp)
  target_link_libraries(PlayerPlaylistTest PRIVATE Qt6::Gui Qt6::WebSockets)
  if(WIN32)
    target_link_libraries(PlayerPlaylistTest PRIVATE msi)
  endif()

  sm_test(MpvEngineTest)
  target_include_directories(MpvEngineTest PRIVATE ../app/src ../third_party)
  target_sources(MpvEngineTest PRIVATE ../app/src/player/MpvEngine.cpp ../app/src/AppDir.cpp)
endif()

if(WIN32 AND SM_BUILD_APP)
  find_package(Qt6 REQUIRED COMPONENTS Quick)
  sm_test(WindowGeometryTest)
  target_sources(WindowGeometryTest PRIVATE ../app/src/TitleBar.cpp ../app/src/player/WindowMode.cpp)
  target_link_libraries(WindowGeometryTest PRIVATE Qt6::Quick comctl32 dwmapi)
endif()
