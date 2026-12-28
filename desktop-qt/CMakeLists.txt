cmake_minimum_required(VERSION 3.21)

# Suslik Media для Windows на C++/Qt (с 3.0.0 заменила Kotlin-версию). Устройство — docs/DESKTOP.md.
project(SuslikMediaQt VERSION 3.2.6 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_AUTOMOC ON)

option(SM_BUILD_APP "Собирать приложение (нужен Qt Quick)" ON)
option(SM_BUILD_TESTS "Собирать тесты ядра" ON)

# Адрес сервера в репозиторий не пишем: SITE_URL из окружения или -DSM_SITE_URL=... (разбор — core/SiteAddress).
if(NOT DEFINED SM_SITE_URL)
  set(SM_SITE_URL "$ENV{SITE_URL}")
endif()

find_package(Qt6 6.4 REQUIRED COMPONENTS Core Network)

if(WIN32 AND SM_BUILD_APP)
  include(FetchContent)
  FetchContent_Declare(sodium
    URL https://download.libsodium.org/libsodium/releases/libsodium-1.0.23-msvc.zip
    URL_HASH SHA256=99500269599821142ec2391ee5b455c3b2a376b22a8230a5ba7e0da5443e5669)
  FetchContent_MakeAvailable(sodium)
  add_library(update_verifier INTERFACE)
  target_include_directories(update_verifier INTERFACE "${sodium_SOURCE_DIR}/include")
  target_link_libraries(update_verifier INTERFACE "${sodium_SOURCE_DIR}/x64/Release/v143/static/libsodium.lib")
  set(key "$ENV{UPDATE_PUBLIC_KEY}")
  string(LENGTH "${key}" key_length)
  if(key AND (NOT key_length EQUAL 64 OR NOT key MATCHES "^[0-9a-fA-F]+$"))
    message(FATAL_ERROR "UPDATE_PUBLIC_KEY must be 32 bytes in hex")
  elseif(NOT key)
    message(WARNING "UPDATE_PUBLIC_KEY missing. Automatic installation disabled.")
  endif()
  target_compile_definitions(update_verifier INTERFACE SODIUM_STATIC SM_UPDATE_KEY="${key}")
endif()

add_subdirectory(core)
if(SM_BUILD_APP)
  add_subdirectory(app)
endif()
if(SM_BUILD_TESTS)
  enable_testing()
  add_subdirectory(tests)
endif()
