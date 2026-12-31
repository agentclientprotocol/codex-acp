# Changelog

## [2.18.1](https://github.com/agentclientprotocol/codex-acp/compare/v2.18.0...v2.18.1) (2026-12-30)


### Bug Fixes

* keep the running turn when a session is resumed ([#954](https://github.com/agentclientprotocol/codex-acp/issues/954)) ([6142ab9](https://github.com/agentclientprotocol/codex-acp/commit/6142ab94cc1dcb3d462f4c4b776e79c6fc7d4bbe))
* merge dotted CODEX_CONFIG keys into the session config tables ([#842](https://github.com/agentclientprotocol/codex-acp/issues/842)) ([d595b1d](https://github.com/agentclientprotocol/codex-acp/commit/d595b1dac82bdd72432df64db27d70589d60985b))
* reap unresponsive native app-servers after SIGTERM ([#852](https://github.com/agentclientprotocol/codex-acp/issues/852)) ([ff13906](https://github.com/agentclientprotocol/codex-acp/commit/ff139065814b38e83a2f2cef16a69bff3d1b271a))
* report every model call of a turn, also a remote compaction ([#961](https://github.com/agentclientprotocol/codex-acp/issues/961)) ([2525afa](https://github.com/agentclientprotocol/codex-acp/commit/2525afa4c19a3158be37cfe194d2dbec403ed4e9))
* report subagent working directories when activity arrives first ([#956](https://github.com/agentclientprotocol/codex-acp/issues/956)) ([bb84214](https://github.com/agentclientprotocol/codex-acp/commit/bb84214fd54082f1bd2fd92f3ba696db38896339))
* retry subagent cancellation during turn registration ([#781](https://github.com/agentclientprotocol/codex-acp/issues/781)) ([664bb6a](https://github.com/agentclientprotocol/codex-acp/commit/664bb6af95cf042fe93cc0fc8702bb96c01e4090))
* **v2:** answer a prompt that Codex records during session/close ([#951](https://github.com/agentclientprotocol/codex-acp/issues/951)) ([f7aafb8](https://github.com/agentclientprotocol/codex-acp/commit/f7aafb80a711efd22ed6d8b54c790373b30faabb))
* **v2:** give each prompt insertion a distinct message ID ([#952](https://github.com/agentclientprotocol/codex-acp/issues/952)) ([9817536](https://github.com/agentclientprotocol/codex-acp/commit/98175365f80864ede900973adc5e58777a8faf40))

## [2.18.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.17.0...v2.18.0) (2026-12-24)


### Features

* report token usage per model call with ACP SDK 2.16 ([#936](https://github.com/agentclientprotocol/codex-acp/issues/936)) ([a27b886](https://github.com/agentclientprotocol/codex-acp/commit/a27b886c94eb50613a2cb059fdc7a0d7cdfbd1d0))


### Bug Fixes

* hold live updates from receipt of a v2 replay request ([#939](https://github.com/agentclientprotocol/codex-acp/issues/939)) ([835ed21](https://github.com/agentclientprotocol/codex-acp/commit/835ed2108083676336f33b87c383a7681b90a74f))
* keep an open session working when reopening it fails ([#933](https://github.com/agentclientprotocol/codex-acp/issues/933)) ([56511f4](https://github.com/agentclientprotocol/codex-acp/commit/56511f41b7f0cc3784aefd678c8fce4e7bee5f19))
* keep auth status updates ordered with query responses ([#940](https://github.com/agentclientprotocol/codex-acp/issues/940)) ([bde605c](https://github.com/agentclientprotocol/codex-acp/commit/bde605cf1483722968dbb0df209c1770f2fcbc21))
* keep CODEX_CONFIG per-tool settings for an MCP server the client hands over ([#875](https://github.com/agentclientprotocol/codex-acp/issues/875)) ([14a7181](https://github.com/agentclientprotocol/codex-acp/commit/14a71812a1dde7fa95a6122e64b85565f512c7af))
* recover command output missed during streaming ([#830](https://github.com/agentclientprotocol/codex-acp/issues/830)) ([84b0f79](https://github.com/agentclientprotocol/codex-acp/commit/84b0f79d6ef19cf29c34e36ea1d864ec70412a9c))
* recover from interrupted session loads and resumes ([#943](https://github.com/agentclientprotocol/codex-acp/issues/943)) ([b848ac0](https://github.com/agentclientprotocol/codex-acp/commit/b848ac04dc42d79dbea1437e971fce343322bbe9))
* reject session options when the capability is disabled ([#938](https://github.com/agentclientprotocol/codex-acp/issues/938)) ([8a0ca33](https://github.com/agentclientprotocol/codex-acp/commit/8a0ca33b8e72290b83679af90c5ff2add1f4783f))
* report lost prompt notifications after draining the turn ([#928](https://github.com/agentclientprotocol/codex-acp/issues/928)) ([267cba5](https://github.com/agentclientprotocol/codex-acp/commit/267cba5cc8f89106287810f4ddcf3132792c3e4f))
* return invalid params for rejected session list cursors ([#937](https://github.com/agentclientprotocol/codex-acp/issues/937)) ([20e9836](https://github.com/agentclientprotocol/codex-acp/commit/20e983686eca5c67dadd6c959297d51915594798))
* stop active subagents when an ACP v1 prompt is cancelled ([#935](https://github.com/agentclientprotocol/codex-acp/issues/935)) ([1d1d8b3](https://github.com/agentclientprotocol/codex-acp/commit/1d1d8b35ed4d2c0710d14c80f6d7742d1c625e1c))
* update codex to 0.180.0 ([#942](https://github.com/agentclientprotocol/codex-acp/issues/942)) ([a811b83](https://github.com/agentclientprotocol/codex-acp/commit/a811b83039dbd03ad4f49bb7d0f2bb19d8283202))

## [2.17.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.16.2...v2.17.0) (2026-12-22)


### Features

* declare the minimum supported Codex version ([#927](https://github.com/agentclientprotocol/codex-acp/issues/927)) ([a356d97](https://github.com/agentclientprotocol/codex-acp/commit/a356d97b1ed61302e8c82409af337c88700e2631))
* report Codex sleep items as ACP tool calls ([#916](https://github.com/agentclientprotocol/codex-acp/issues/916)) ([6f9a4b9](https://github.com/agentclientprotocol/codex-acp/commit/6f9a4b9c4e2b5a88f4b425f23a21701a50dc7444))
* support ephemeral ACP sessions ([#391](https://github.com/agentclientprotocol/codex-acp/issues/391)) ([b8f3f22](https://github.com/agentclientprotocol/codex-acp/commit/b8f3f224b2b44d0076650beb026e42525ec7e2cc))
* support host-provided sandboxes with user approvals ([#925](https://github.com/agentclientprotocol/codex-acp/issues/925)) ([c84a6a4](https://github.com/agentclientprotocol/codex-acp/commit/c84a6a47af7c1f3dad93836449acbe3eef93deac))


### Bug Fixes

* deliver async question forms after session resume ([#838](https://github.com/agentclientprotocol/codex-acp/issues/838)) ([611b381](https://github.com/agentclientprotocol/codex-acp/commit/611b381b8c01c54f1b1ba1c2fa7a2a9d94c96b31))
* find sessions through symlinked working directories ([#785](https://github.com/agentclientprotocol/codex-acp/issues/785)) ([9460f13](https://github.com/agentclientprotocol/codex-acp/commit/9460f13a1f99c0033cc223e8467f23dea1b550ca))
* keep a selected mode when a session reopens before its next prompt ([#926](https://github.com/agentclientprotocol/codex-acp/issues/926)) ([9a298a8](https://github.com/agentclientprotocol/codex-acp/commit/9a298a8976d1bacee7f3fda98aa14b041771092a))
* run commands in symlinked workspaces on macOS ([#929](https://github.com/agentclientprotocol/codex-acp/issues/929)) ([5eab494](https://github.com/agentclientprotocol/codex-acp/commit/5eab494b92b2dc92a65faffb383cd092a537c19f))
* wait for session MCP servers to stop on close ([#922](https://github.com/agentclientprotocol/codex-acp/issues/922)) ([a457d7b](https://github.com/agentclientprotocol/codex-acp/commit/a457d7b679e8dfde0ef12021933d54c969786a93))

## [2.16.2](https://github.com/agentclientprotocol/codex-acp/compare/v2.16.1...v2.16.2) (2026-12-21)


### Bug Fixes

* apply the selected permission mode to new and resumed goals ([#920](https://github.com/agentclientprotocol/codex-acp/issues/920)) ([46928f4](https://github.com/agentclientprotocol/codex-acp/commit/46928f477714a96ad56c4825f5010d50f0a5cc77))
* keep configured writable roots under managed permission allowlists ([#918](https://github.com/agentclientprotocol/codex-acp/issues/918)) ([cf510f7](https://github.com/agentclientprotocol/codex-acp/commit/cf510f78f72b050bb3e2de3ce5d25d347d89d66c))
* stop foreground commands when cancelling a turn ([#921](https://github.com/agentclientprotocol/codex-acp/issues/921)) ([84cb5d1](https://github.com/agentclientprotocol/codex-acp/commit/84cb5d1dc2efe263efe5ba2421ca82ee9ebbcc55))
* update codex to 0.179.0 ([#913](https://github.com/agentclientprotocol/codex-acp/issues/913)) ([4acceb4](https://github.com/agentclientprotocol/codex-acp/commit/4acceb465c59b8352b626c4aed3b25fbe0db8950))

## [2.16.1](https://github.com/agentclientprotocol/codex-acp/compare/v2.16.0...v2.16.1) (2026-12-16)


### Bug Fixes

* preserve configured sandbox permissions in workspace modes ([#903](https://github.com/agentclientprotocol/codex-acp/issues/903)) ([1e3de7b](https://github.com/agentclientprotocol/codex-acp/commit/1e3de7b654dba706d141ffb364b58dc25fa311ed)), closes [#477](https://github.com/agentclientprotocol/codex-acp/issues/477) [#766](https://github.com/agentclientprotocol/codex-acp/issues/766)
* replay embedded images as ACP image blocks ([#907](https://github.com/agentclientprotocol/codex-acp/issues/907)) ([3ad1541](https://github.com/agentclientprotocol/codex-acp/commit/3ad154119419f04a1cc94ae313842e94d96e7216))
* replay subagent activity when reasoning effort is omitted ([#886](https://github.com/agentclientprotocol/codex-acp/issues/886)) ([c965e54](https://github.com/agentclientprotocol/codex-acp/commit/c965e54407ca04fc00d9ba8047d8c992bdf27116))
* send the command that Codex runs in command and approval rawInput ([#821](https://github.com/agentclientprotocol/codex-acp/issues/821)) ([ecdd506](https://github.com/agentclientprotocol/codex-acp/commit/ecdd506fe1100486a728df834bc9310401472e81))
* update codex to 0.178.0 ([#906](https://github.com/agentclientprotocol/codex-acp/issues/906)) ([69383b8](https://github.com/agentclientprotocol/codex-acp/commit/69383b8d4df3578e1313ee2cd9b9b4f0a1a0ab0a))

## [2.16.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.15.0...v2.16.0) (2026-12-15)


### Features

* add session/rewind for ACP v1 and v2 ([#899](https://github.com/agentclientprotocol/codex-acp/issues/899)) ([e35102a](https://github.com/agentclientprotocol/codex-acp/commit/e35102ab65c750e3ef831fdab1ba53d3aaaec46d))
* offer speed as one select with Ultrafast ([#902](https://github.com/agentclientprotocol/codex-acp/issues/902)) ([ca6d217](https://github.com/agentclientprotocol/codex-acp/commit/ca6d2170963c6096674195fd948006c98e21b376))


### Bug Fixes

* keep the skills of additional directories to their own session ([#896](https://github.com/agentclientprotocol/codex-acp/issues/896)) ([377112e](https://github.com/agentclientprotocol/codex-acp/commit/377112eed889d87a5ff462275449f0d0beac0d92))
* preserve session permissions on resume and fork ([#890](https://github.com/agentclientprotocol/codex-acp/issues/890)) ([0c12741](https://github.com/agentclientprotocol/codex-acp/commit/0c127414285a873f11a606674ab594916c1e9ea1))
* preserve the saved model and reasoning effort when reopening a session ([#898](https://github.com/agentclientprotocol/codex-acp/issues/898)) ([ad00bc8](https://github.com/agentclientprotocol/codex-acp/commit/ad00bc8110a81a499914597580bf0319cea6d7c1))
* refresh client MCP servers when reopening a session ([#900](https://github.com/agentclientprotocol/codex-acp/issues/900)) ([f4eaabe](https://github.com/agentclientprotocol/codex-acp/commit/f4eaabe777d7a89590dcb06a462e40f5993ba6d4))
* reject terminal ACP v1 provider failures ([#874](https://github.com/agentclientprotocol/codex-acp/issues/874)) ([f5f5f80](https://github.com/agentclientprotocol/codex-acp/commit/f5f5f8041abe3f30ad58b78a74ed44a909cfccd3))

## [2.15.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.14.1...v2.15.0) (2026-12-14)


### Features

* label quota meters by window duration ([#885](https://github.com/agentclientprotocol/codex-acp/issues/885)) ([accc676](https://github.com/agentclientprotocol/codex-acp/commit/accc6769351a4c65517be354c8a53a75167cefc8))


### Bug Fixes

* release the title-generation thread after the title turn ([#629](https://github.com/agentclientprotocol/codex-acp/issues/629)) ([b88711f](https://github.com/agentclientprotocol/codex-acp/commit/b88711fca78e804915a3427443b63d51302041fb))
* restore startup on Node.js versions without zstd support ([#884](https://github.com/agentclientprotocol/codex-acp/issues/884)) ([8a8c66d](https://github.com/agentclientprotocol/codex-acp/commit/8a8c66d2613663fa5390d45e9d931b4103b4b54f))
* start the title thread with the configured MCP servers disabled ([#661](https://github.com/agentclientprotocol/codex-acp/issues/661)) ([f0a796a](https://github.com/agentclientprotocol/codex-acp/commit/f0a796aeb6a49bbe5e3e508fb149127946391784))
* update codex to 0.177.4 ([#887](https://github.com/agentclientprotocol/codex-acp/issues/887)) ([4a93ccc](https://github.com/agentclientprotocol/codex-acp/commit/4a93ccc2684345cb4b71fe34ad43531057dccaea))

## [2.14.1](https://github.com/agentclientprotocol/codex-acp/compare/v2.14.0...v2.14.1) (2026-12-12)


### Bug Fixes

* update codex to 0.177.1 ([#876](https://github.com/agentclientprotocol/codex-acp/issues/876)) ([17caeb5](https://github.com/agentclientprotocol/codex-acp/commit/17caeb5725aa9416840cc1c087bdf0b8b0b56bc5))
* update codex to 0.177.3 ([ec0e60c](https://github.com/agentclientprotocol/codex-acp/commit/ec0e60cf4cddfb4aaa05fb640931862acd8aae87))

## [2.14.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.13.0...v2.14.0) (2026-12-11)


### Features

* announce a session cursor for the end of the session ([#856](https://github.com/agentclientprotocol/codex-acp/issues/856)) ([f2d3d65](https://github.com/agentclientprotocol/codex-acp/commit/f2d3d6578833c1aa00d3166e21a6e734e5602b74))
* answer _providers/models with the known Codex models (IJAI-7608) ([#828](https://github.com/agentclientprotocol/codex-acp/issues/828)) ([dc65c0e](https://github.com/agentclientprotocol/codex-acp/commit/dc65c0e2fb02d43ab98cb34dbb15c6cbff255c56))
* expose stored transcript text for Air session search ([ba97b77](https://github.com/agentclientprotocol/codex-acp/commit/ba97b77bba24061d8e20bb48da4f7a64bfd33e46))
* offer every model of a gateway listing with x_air (IJAI-7609) ([#829](https://github.com/agentclientprotocol/codex-acp/issues/829)) ([da127ef](https://github.com/agentclientprotocol/codex-acp/commit/da127ef1c7dcf1e3532b1ec68b4176e6dc6fdc7d))
* report connection-wide ACP account quota ([#865](https://github.com/agentclientprotocol/codex-acp/issues/865)) ([38834ce](https://github.com/agentclientprotocol/codex-acp/commit/38834ce01f1582341ccc1fdf5071559d6670aac5))
* support Codex Ultrafast mode (IJAI-8151) ([#861](https://github.com/agentclientprotocol/codex-acp/issues/861)) ([74e6069](https://github.com/agentclientprotocol/codex-acp/commit/74e60696858645bdd47e16b929087ba80f540ecb))


### Bug Fixes

* align the adapter with ACP SDK 2.14 ([#864](https://github.com/agentclientprotocol/codex-acp/issues/864)) ([38a82ce](https://github.com/agentclientprotocol/codex-acp/commit/38a82ceedd351841cf26b6a9d86f808a2fdcf051))
* bound transcript scans and recheck selected rollouts ([d3f0ea2](https://github.com/agentclientprotocol/codex-acp/commit/d3f0ea25aad0eec653caaf7170e47ac9f07f6778))
* delete stored ACP v2 sessions and report edited paths ([#868](https://github.com/agentclientprotocol/codex-acp/issues/868)) ([20adc91](https://github.com/agentclientprotocol/codex-acp/commit/20adc91cb1421107a3eba61dfae9b00ece0b8538))
* end gateway turns when the gateway refuses connections (IJAI-6685) ([#846](https://github.com/agentclientprotocol/codex-acp/issues/846)) ([0810647](https://github.com/agentclientprotocol/codex-acp/commit/081064778e57de696765fdc2260abb8aa2d3bd0a))
* hide the Codex App heartbeat block at the end of agent messages (IJAI-7720) ([#858](https://github.com/agentclientprotocol/codex-acp/issues/858)) ([6cf2a26](https://github.com/agentclientprotocol/codex-acp/commit/6cf2a263be98f76e9e4074985f4ff9e82e96d47e))
* keep a `_session/read` cursor valid when a native subagent state follows the history ([#833](https://github.com/agentclientprotocol/codex-acp/issues/833)) ([de6c621](https://github.com/agentclientprotocol/codex-acp/commit/de6c62145721fa00fc5cdcdd360057da81c9bcd6))
* keep transcript snapshots stable across slow reads ([444e6a6](https://github.com/agentclientprotocol/codex-acp/commit/444e6a63a9b18ea578b356307fd3abc69c874867))
* let a new login replace a pending one ([#869](https://github.com/agentclientprotocol/codex-acp/issues/869)) ([97418c6](https://github.com/agentclientprotocol/codex-acp/commit/97418c6942cbeef1ec28a23bb6e658067c35606f))
* report ACP v2 background work during active turns ([#872](https://github.com/agentclientprotocol/codex-acp/issues/872)) ([d8ca7eb](https://github.com/agentclientprotocol/codex-acp/commit/d8ca7eb5b5213937725e2fb95ca52c8abad99a65))
* respect managed approval requirements in modes and AIR failure titles (IJAI-7269) ([#848](https://github.com/agentclientprotocol/codex-acp/issues/848)) ([c2fa0a4](https://github.com/agentclientprotocol/codex-acp/commit/c2fa0a4225df83c690daeff03b7834e93af54914))
* respect saved project trust decisions ([#870](https://github.com/agentclientprotocol/codex-acp/issues/870)) ([2591719](https://github.com/agentclientprotocol/codex-acp/commit/2591719aae76154fcdb46c313c7948aa8ae36e7e))
* respond with AuthRequired if the auth account read fails ([#753](https://github.com/agentclientprotocol/codex-acp/issues/753)) ([ba54ac4](https://github.com/agentclientprotocol/codex-acp/commit/ba54ac4efd9a75617cbe63c6300f1b8d02d7df70))
* restore foreground state on resume and identify fork deletion errors ([#871](https://github.com/agentclientprotocol/codex-acp/issues/871)) ([96ebc70](https://github.com/agentclientprotocol/codex-acp/commit/96ebc70a607611a3980fe68b18b1b9aa73f63dd6))
* return a typed error when a chat cannot resume on its model provider (IJAI-7982) ([#859](https://github.com/agentclientprotocol/codex-acp/issues/859)) ([0c4a588](https://github.com/agentclientprotocol/codex-acp/commit/0c4a5880b400d73396b1b821625418537940350a))
* update codex to 0.173.0 ([#837](https://github.com/agentclientprotocol/codex-acp/issues/837)) ([02280f2](https://github.com/agentclientprotocol/codex-acp/commit/02280f2189f37d647b4e7785a109d30a511698b6))
* update codex to 0.174.0 ([#844](https://github.com/agentclientprotocol/codex-acp/issues/844)) ([15bfd62](https://github.com/agentclientprotocol/codex-acp/commit/15bfd62234d005aa6f381fa70255b07852b3db81))
* update codex to 0.175.0 ([#860](https://github.com/agentclientprotocol/codex-acp/issues/860)) ([c3d7d7c](https://github.com/agentclientprotocol/codex-acp/commit/c3d7d7c40eeae74d94f41688c415f2ac1cd3818c))
* update codex to 0.176.0 ([#867](https://github.com/agentclientprotocol/codex-acp/issues/867)) ([fa5b489](https://github.com/agentclientprotocol/codex-acp/commit/fa5b489801ff41d992e582de08da9069cabdc100))
* update to ACP SDK 2.13.2 and handle protocol renegotiation ([#855](https://github.com/agentclientprotocol/codex-acp/issues/855)) ([c288ba5](https://github.com/agentclientprotocol/codex-acp/commit/c288ba5a2d3c8eb3ac2367706ebbbb93ea766ff6))
* use question text for async elicitation titles ([#873](https://github.com/agentclientprotocol/codex-acp/issues/873)) ([cff01f1](https://github.com/agentclientprotocol/codex-acp/commit/cff01f16e05419e5266bb807096d7c23a958765c))


### Performance Improvements

* keep a quiet `_session/read` poll cheap for a session with subagents ([#834](https://github.com/agentclientprotocol/codex-acp/issues/834)) ([9bcc3ee](https://github.com/agentclientprotocol/codex-acp/commit/9bcc3eee4905a696037dad57063d4df9b5e5732f))
* skip the second `_session/read` replay when storage did not change ([#835](https://github.com/agentclientprotocol/codex-acp/issues/835)) ([40ce9e5](https://github.com/agentclientprotocol/codex-acp/commit/40ce9e5dd42a8f32e976809fc70e45042b2c08b9))

## [2.13.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.12.1...v2.13.0) (2026-12-02)


### Features

* add read-only session history replay via _session/read ([1954c60](https://github.com/agentclientprotocol/codex-acp/commit/1954c6070967a03e6e6a8dc847644fa8293cf2b2))
* name the session and tool call of an MCP-over-ACP request ([#802](https://github.com/agentclientprotocol/codex-acp/issues/802)) ([c05f3be](https://github.com/agentclientprotocol/codex-acp/commit/c05f3be090d577050b70bf30ab21f2bca5b2096c))
* read session history from a replay cursor ([3aff569](https://github.com/agentclientprotocol/codex-acp/commit/3aff569184afeb3f5a85d86c387738f426f69cb0))


### Bug Fixes

* avoid listing turns for root session read cursors ([5ed62bd](https://github.com/agentclientprotocol/codex-acp/commit/5ed62bdf6cdc694eba7afcbaa849734751c753e2))
* deduplicate review output ([#818](https://github.com/agentclientprotocol/codex-acp/issues/818)) ([d412e1c](https://github.com/agentclientprotocol/codex-acp/commit/d412e1cb79db3886729a83f3024ff20c18d13784))
* improve subagent reporting, replay, and MCP tool call titles ([#825](https://github.com/agentclientprotocol/codex-acp/issues/825)) ([cbd5b53](https://github.com/agentclientprotocol/codex-acp/commit/cbd5b535e4a28cb833ef69a18a3b1d3747cafc68))
* keep session previews repeatable and reject incomplete history ([e3e2b5e](https://github.com/agentclientprotocol/codex-acp/commit/e3e2b5e572b680ba8104aba20bc606ac2e07ff62))
* provide MCP permission prompt metadata for ACP v2 ([#758](https://github.com/agentclientprotocol/codex-acp/issues/758)) ([04fc265](https://github.com/agentclientprotocol/codex-acp/commit/04fc265298f65ddb278517d2d704b4bc62d39d36))
* publish session titles during the first turn ([#811](https://github.com/agentclientprotocol/codex-acp/issues/811)) ([08746f8](https://github.com/agentclientprotocol/codex-acp/commit/08746f8ace76bb43b1f8cd15beeb253f1b33b924))
* release failed fork subscriptions after competing opens ([9b98550](https://github.com/agentclientprotocol/codex-acp/commit/9b985509b6317a51ba77a19ef23561b7cfa746c2))
* send async question dismissals to Codex (IJAI-7116) ([#806](https://github.com/agentclientprotocol/codex-acp/issues/806)) ([68096e5](https://github.com/agentclientprotocol/codex-acp/commit/68096e5a80fb5705a86332edd0039d0afd68168c))
* show messages between Codex subagents and their parents ([#824](https://github.com/agentclientprotocol/codex-acp/issues/824)) ([976dc9d](https://github.com/agentclientprotocol/codex-acp/commit/976dc9d4021cb3c01d5256eafda82f2d30696fb4))
* synchronize the v2 session title outside the read cursor ([37e2d3a](https://github.com/agentclientprotocol/codex-acp/commit/37e2d3aee2c5828cda7f559632f59827df0eb7e7))


### Performance Improvements

* avoid replaying unchanged paginated session reads ([5ed78e1](https://github.com/agentclientprotocol/codex-acp/commit/5ed78e194f50847969fec810c00eb351f7060cf8))

## [2.12.1](https://github.com/agentclientprotocol/codex-acp/compare/v2.12.0...v2.12.1) (2026-11-26)


### Bug Fixes

* update codex to 0.172.0 ([#800](https://github.com/agentclientprotocol/codex-acp/issues/800)) ([61b214e](https://github.com/agentclientprotocol/codex-acp/commit/61b214e774faf251fa1e3fe08fed5451da52056a))

## [2.12.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.11.0...v2.12.0) (2026-11-24)


### Features

* session cursors and in-place session rewind ([#801](https://github.com/agentclientprotocol/codex-acp/issues/801)) ([caedc6d](https://github.com/agentclientprotocol/codex-acp/commit/caedc6d6b471c2d802039026d8921f43abaff3e1))

## [2.11.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.10.0...v2.11.0) (2026-11-23)


### Features

* experimental support for session options ([#797](https://github.com/agentclientprotocol/codex-acp/issues/797)) ([47f9a07](https://github.com/agentclientprotocol/codex-acp/commit/47f9a0788da6be5d7d3c4fd7b170d75f83e8bbd6))


### Bug Fixes

* Closing the gaps for the ACP v2 support ([#744](https://github.com/agentclientprotocol/codex-acp/issues/744)) ([394f2fa](https://github.com/agentclientprotocol/codex-acp/commit/394f2fadcdc7117aeb0c87bccd8897cb1c2a3870))
* send ACP v2 terminal output with CRLF ([#795](https://github.com/agentclientprotocol/codex-acp/issues/795)) ([e1a0da5](https://github.com/agentclientprotocol/codex-acp/commit/e1a0da5add607d9e549788388eb0584269821b5d))

## [2.10.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.9.0...v2.10.0) (2026-11-23)


### Features

* send per-model reasoning efforts in the model config option ([#789](https://github.com/agentclientprotocol/codex-acp/issues/789)) ([15c3808](https://github.com/agentclientprotocol/codex-acp/commit/15c3808576dd349226dfb559094029d8a326f258))

## [2.9.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.8.0...v2.9.0) (2026-11-21)


### Features

* support auth/status on ACP v1 and v2 ([#782](https://github.com/agentclientprotocol/codex-acp/issues/782)) ([4f2bdd8](https://github.com/agentclientprotocol/codex-acp/commit/4f2bdd82d0810ac23cb2c03ff8e4789897ae70dd))


### Bug Fixes

* align the adapter with ACP SDK 2.9 and v2 Preview ([#787](https://github.com/agentclientprotocol/codex-acp/issues/787)) ([556045e](https://github.com/agentclientprotocol/codex-acp/commit/556045e3fc6e95daad2989fede1a22caaaceae78))
* update codex to 0.171.0 ([#784](https://github.com/agentclientprotocol/codex-acp/issues/784)) ([e49d438](https://github.com/agentclientprotocol/codex-acp/commit/e49d438a57841436e2f71129dc231ed5359979f8))
* validate MCP declarations and preserve Markdown with ACP SDK 2.9.1 ([#788](https://github.com/agentclientprotocol/codex-acp/issues/788)) ([e67bc09](https://github.com/agentclientprotocol/codex-acp/commit/e67bc0985eed2bb7f7d2d0298205202c16ca8609))

## [2.8.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.7.0...v2.8.0) (2026-11-19)


### Features

* report ACP v2 background work and cancel individual terminals ([#777](https://github.com/agentclientprotocol/codex-acp/issues/777)) ([74dffa0](https://github.com/agentclientprotocol/codex-acp/commit/74dffa08b1f7d75ca584a353d038e56e983b69d8))
* support MCP-over-ACP in the Codex adapter ([#771](https://github.com/agentclientprotocol/codex-acp/issues/771)) ([b9503ae](https://github.com/agentclientprotocol/codex-acp/commit/b9503aef790c5ca473348fb5580de9869bb5174a))


### Bug Fixes

* align adapter with ACP SDK 2.7 and current protocol rules ([#769](https://github.com/agentclientprotocol/codex-acp/issues/769)) ([887aab6](https://github.com/agentclientprotocol/codex-acp/commit/887aab698f29fa92f6736c1c4701fc79bd2a5391))
* align adapter with ACP SDK 2.8 and current protocol rules ([#775](https://github.com/agentclientprotocol/codex-acp/issues/775)) ([0a17129](https://github.com/agentclientprotocol/codex-acp/commit/0a17129cecc0f3c6577e91db81178f0141de8b00))
* avoid stack overflow when snapshotting deeply nested JSON ([#742](https://github.com/agentclientprotocol/codex-acp/issues/742)) ([06425cc](https://github.com/agentclientprotocol/codex-acp/commit/06425ccae69f83bc0324b0e44e250b039f7d0b86))
* put model settings first in session config options ([#778](https://github.com/agentclientprotocol/codex-acp/issues/778)) ([3645fab](https://github.com/agentclientprotocol/codex-acp/commit/3645fabfc9c7a5bf465131ba3cd3e9496bc27e97))
* update codex to 0.170.0 ([#780](https://github.com/agentclientprotocol/codex-acp/issues/780)) ([77b12a1](https://github.com/agentclientprotocol/codex-acp/commit/77b12a199a81307e10020de284edb0f5b46541d8))

## [2.7.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.6.0...v2.7.0) (2026-11-16)


### Features

* report delegated tasks as session messages and reference children from tool calls ([#760](https://github.com/agentclientprotocol/codex-acp/issues/760)) ([6567651](https://github.com/agentclientprotocol/codex-acp/commit/656765115f82253c79f87918abb77189c114a799))
* send structured plans as items plan_update when the client supports it ([#752](https://github.com/agentclientprotocol/codex-acp/issues/752)) ([ab7a968](https://github.com/agentclientprotocol/codex-acp/commit/ab7a968e982a95d8a765c1e6c6682a520d4f7638))
* show the retry cause as details of the AIR retry warning ([#755](https://github.com/agentclientprotocol/codex-acp/issues/755)) ([e981b3c](https://github.com/agentclientprotocol/codex-acp/commit/e981b3c8c5236e715311964b1cb0044cc6fd54c3))


### Bug Fixes

* Map priority mode to fast ([#327](https://github.com/agentclientprotocol/codex-acp/issues/327)) ([52cc518](https://github.com/agentclientprotocol/codex-acp/commit/52cc518a371eb0a23d4d23ebe1dd1c657461b25c))
* report hooks that block or stop Codex ([#767](https://github.com/agentclientprotocol/codex-acp/issues/767)) ([bcf0e92](https://github.com/agentclientprotocol/codex-acp/commit/bcf0e925ae2222daa899aeec06e32e3ffd4c84eb))

## [2.6.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.5.0...v2.6.0) (2026-11-06)


### Features

* expose configured permission profiles as modes ([#395](https://github.com/agentclientprotocol/codex-acp/issues/395)) ([caf2e87](https://github.com/agentclientprotocol/codex-acp/commit/caf2e879bd1e740f2aafcdfa6fdd5a38e176f8f7))
* predict the follow-up prompt with thread/sample on the session thread ([#740](https://github.com/agentclientprotocol/codex-acp/issues/740)) ([f9cb470](https://github.com/agentclientprotocol/codex-acp/commit/f9cb470edba4776ad34917eb3adb819441323b47))
* show async Codex questions as elicitations ([#707](https://github.com/agentclientprotocol/codex-acp/issues/707)) ([cc57c7e](https://github.com/agentclientprotocol/codex-acp/commit/cc57c7ec18b2b541279ab6c26820b3b4ebe507eb))
* update ACP SDK to 2.4 and align protocol behavior ([#727](https://github.com/agentclientprotocol/codex-acp/issues/727)) ([ab513aa](https://github.com/agentclientprotocol/codex-acp/commit/ab513aa482c36233b0251f904b97474272e864ec))


### Bug Fixes

* clear stale entity metadata during ACP v2 replay ([#716](https://github.com/agentclientprotocol/codex-acp/issues/716)) ([580d8b9](https://github.com/agentclientprotocol/codex-acp/commit/580d8b926b3350ae8a3c74d54da81df311601d85))
* defer startup interactions until session setup is delivered ([#714](https://github.com/agentclientprotocol/codex-acp/issues/714)) ([ad993bb](https://github.com/agentclientprotocol/codex-acp/commit/ad993bb13ad9b8941a5db6c27ba94ff8b5e43ce9))
* fence turn interrupt retries to the original prompt ([#723](https://github.com/agentclientprotocol/codex-acp/issues/723)) ([9c33f86](https://github.com/agentclientprotocol/codex-acp/commit/9c33f86df22e809815a1879b9edd47c57176e63b))
* match vendor-prefixed gateway model ids such as OpenRouter's ([#731](https://github.com/agentclientprotocol/codex-acp/issues/731)) ([29195ec](https://github.com/agentclientprotocol/codex-acp/commit/29195ecef0268a29f5bd5728cfb3fa541bcacf03))
* preserve sibling session metadata namespace fields ([#718](https://github.com/agentclientprotocol/codex-acp/issues/718)) ([3720341](https://github.com/agentclientprotocol/codex-acp/commit/3720341569e59b272177a6f39e715b4e47a2631f))
* publish complete configuration updates for session changes ([#715](https://github.com/agentclientprotocol/codex-acp/issues/715)) ([b7ac0bf](https://github.com/agentclientprotocol/codex-acp/commit/b7ac0bfb0cfd12e675659e267cc1f73ea76fc3d5))
* release the prompt suggestion thread and keep it minimal ([#709](https://github.com/agentclientprotocol/codex-acp/issues/709)) ([82ad58f](https://github.com/agentclientprotocol/codex-acp/commit/82ad58f17adbc04ccc9c97175e11693982ab7a92))
* report verified standard subagent directories ([#722](https://github.com/agentclientprotocol/codex-acp/issues/722)) ([7d7e95a](https://github.com/agentclientprotocol/codex-acp/commit/7d7e95a95d55b55a53fb9ee18cd2d57db29b1e2c))
* resynchronize current session metadata on ACP v2 resume ([#717](https://github.com/agentclientprotocol/codex-acp/issues/717)) ([927c480](https://github.com/agentclientprotocol/codex-acp/commit/927c4802f83c0859b439e7d641b5eb692560e5df))
* scope authentication cancellation and initial status delivery ([#720](https://github.com/agentclientprotocol/codex-acp/issues/720)) ([e059ab7](https://github.com/agentclientprotocol/codex-acp/commit/e059ab7060bf99f9823c90dbb92b6df9568d5a03))
* show commands in Zed approval prompts ([#735](https://github.com/agentclientprotocol/codex-acp/issues/735)) ([cca2dca](https://github.com/agentclientprotocol/codex-acp/commit/cca2dca479da3a17dabaa48110efebf0aa349830))
* skip the app-server restart when providers/set repeats the applied config ([#728](https://github.com/agentclientprotocol/codex-acp/issues/728)) ([3b35338](https://github.com/agentclientprotocol/codex-acp/commit/3b35338e97eed0a946d90c5ba2aba490a079705a))
* start the Codex app-server with the provider of the gateway routing ([#733](https://github.com/agentclientprotocol/codex-acp/issues/733)) ([cbcd446](https://github.com/agentclientprotocol/codex-acp/commit/cbcd4462d93edcf441c437f1dbf16602a577fe69))
* suppress session messages after close ([#712](https://github.com/agentclientprotocol/codex-acp/issues/712)) ([85bf932](https://github.com/agentclientprotocol/codex-acp/commit/85bf932c129cd4c4cb92ed47c4e4bcae57b71b2c))
* synchronize resumed titles and reset replayed message metadata ([#713](https://github.com/agentclientprotocol/codex-acp/issues/713)) ([ef45a6d](https://github.com/agentclientprotocol/codex-acp/commit/ef45a6d97cd81810aaebcba9533af5411dadec6f))
* tear down session interactions and background processes on close ([#711](https://github.com/agentclientprotocol/codex-acp/issues/711)) ([1e89efa](https://github.com/agentclientprotocol/codex-acp/commit/1e89efa3b7f4b7cfa0b4b69b641ae467671715de))
* update ACP SDK to 2.2 and align protocol behavior ([#710](https://github.com/agentclientprotocol/codex-acp/issues/710)) ([6f96fbe](https://github.com/agentclientprotocol/codex-acp/commit/6f96fbeaee722c0a273bb62104366c6b7d9688fe))
* update codex to 0.166.0 ([#734](https://github.com/agentclientprotocol/codex-acp/issues/734)) ([e53f23e](https://github.com/agentclientprotocol/codex-acp/commit/e53f23e96c4d6d600faa94ef0f012cdd4aec32f1))

## [2.5.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.4.0...v2.5.0) (2026-10-29)


### Features

* publish a predicted follow-up prompt as _meta.promptSuggestions ([#703](https://github.com/agentclientprotocol/codex-acp/issues/703)) ([87569c5](https://github.com/agentclientprotocol/codex-acp/commit/87569c5a9e095ee99acf83d0d7062c9835f2d176))


### Bug Fixes

* update ACP SDK to 2.1 and align protocol behavior ([#704](https://github.com/agentclientprotocol/codex-acp/issues/704)) ([597a037](https://github.com/agentclientprotocol/codex-acp/commit/597a03767ebd3356825284efae8746e84b1dd1bd))

## [2.4.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.3.0...v2.4.0) (2026-10-29)


### Features

* add batch session metadata lookup ([#669](https://github.com/agentclientprotocol/codex-acp/issues/669)) ([0539d3d](https://github.com/agentclientprotocol/codex-acp/commit/0539d3da63948f55be3a90727fc550db40c5e8bb))
* add live standard ACP subagent sessions ([#682](https://github.com/agentclientprotocol/codex-acp/issues/682)) ([fe3ae92](https://github.com/agentclientprotocol/codex-acp/commit/fe3ae92487f991fe456541f3e9344732faeadac7))
* replay recorded subagent conversations ([#684](https://github.com/agentclientprotocol/codex-acp/issues/684)) ([bbe14f6](https://github.com/agentclientprotocol/codex-acp/commit/bbe14f6661bb90027938374346f15cc7254708a6))


### Bug Fixes

* explain an unreachable ChatGPT backend as a connection failure ([#697](https://github.com/agentclientprotocol/codex-acp/issues/697)) ([b7ca688](https://github.com/agentclientprotocol/codex-acp/commit/b7ca6881c4b45f53a7e929d31427c4a4a3a7fe89))
* recover recorded paths for known subagents ([#687](https://github.com/agentclientprotocol/codex-acp/issues/687)) ([6cce035](https://github.com/agentclientprotocol/codex-acp/commit/6cce03545eaaf5daef849aa9647d4ccfdc22eb41))
* render Codex file citations as Markdown links, parsed the way Codex does ([#698](https://github.com/agentclientprotocol/codex-acp/issues/698)) ([3f6d371](https://github.com/agentclientprotocol/codex-acp/commit/3f6d371b142efc1bc7efe66de665c511d7744a6c))
* support a host-owned idle steering fallback ([#593](https://github.com/agentclientprotocol/codex-acp/issues/593)) ([356abaf](https://github.com/agentclientprotocol/codex-acp/commit/356abaf0e7b5194489b62304011a37e5b02f1184))
* update codex to 0.165.0 ([#692](https://github.com/agentclientprotocol/codex-acp/issues/692)) ([e0de9bb](https://github.com/agentclientprotocol/codex-acp/commit/e0de9bb4662481fa8210ce32ff246af82cebe6c3))


### Performance Improvements

* no rollout reads and no archived listing for the session list ([#689](https://github.com/agentclientprotocol/codex-acp/issues/689)) ([582e545](https://github.com/agentclientprotocol/codex-acp/commit/582e545eb1868763645ea59b1a2c106e50d5d471))

## [2.3.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.2.2...v2.3.0) (2026-10-26)


### Features

* add ACP v2 support again ([#620](https://github.com/agentclientprotocol/codex-acp/issues/620)) ([9e1690f](https://github.com/agentclientprotocol/codex-acp/commit/9e1690ff79aad55f173721907c7a65d9fe8b8d64))
* mark session list rows of worktrees Codex made (agentWorktree) ([#631](https://github.com/agentclientprotocol/codex-acp/issues/631)) ([aa02d43](https://github.com/agentclientprotocol/codex-acp/commit/aa02d439f2d7a47a1338c9db92b62780555a460b))
* narrow models to what the providers/set gateway lists ([#627](https://github.com/agentclientprotocol/codex-acp/issues/627)) ([3f555f9](https://github.com/agentclientprotocol/codex-acp/commit/3f555f9cd9566b759aef2711d1dbec1e3220dfa3))
* report the model of each native subagent session ([#678](https://github.com/agentclientprotocol/codex-acp/issues/678)) ([51005a6](https://github.com/agentclientprotocol/codex-acp/commit/51005a6e11fd2cb7caa2d27fcfdd5ad0fbf41027))
* return initial ACP v2 session commands ([#652](https://github.com/agentclientprotocol/codex-acp/issues/652)) ([5e9b7c5](https://github.com/agentclientprotocol/codex-acp/commit/5e9b7c55a023683829559d6c5c90a3bc3af5903b))
* support AIR sessionIndex extension ([#590](https://github.com/agentclientprotocol/codex-acp/issues/590)) v2 ([#622](https://github.com/agentclientprotocol/codex-acp/issues/622)) ([2fd758c](https://github.com/agentclientprotocol/codex-acp/commit/2fd758ce212e0f1121f0fe608d7d59cc169cc65c))
* support append-mode ACP system prompts ([#653](https://github.com/agentclientprotocol/codex-acp/issues/653)) ([5993a12](https://github.com/agentclientprotocol/codex-acp/commit/5993a12febe914d556332fc81f70e2b4613ee104))


### Bug Fixes

* disable Codex's Visualize skill, whose output ACP clients show as raw text ([#667](https://github.com/agentclientprotocol/codex-acp/issues/667)) ([0ba94f5](https://github.com/agentclientprotocol/codex-acp/commit/0ba94f520ec521a5a23353dbf34e51ca488b92c9))
* display the selected wire provider as JetBrains Air Gateway ([#589](https://github.com/agentclientprotocol/codex-acp/issues/589)) ([cc54abf](https://github.com/agentclientprotocol/codex-acp/commit/cc54abf3e4cdb6e58629b24060b0a1e39be73c0a))
* explain Codex config load errors caused by a deleted working directory ([#626](https://github.com/agentclientprotocol/codex-acp/issues/626)) ([a636804](https://github.com/agentclientprotocol/codex-acp/commit/a636804e57d41c3ec52c40aab9ffcef70de3db5d))
* explain invalid_encrypted_content errors after a provider change ([#668](https://github.com/agentclientprotocol/codex-acp/issues/668)) ([a77829f](https://github.com/agentclientprotocol/codex-acp/commit/a77829fecc87cebbb2e53782ce6795aee072adc8))
* hold a fork back from the session list until its session/fork response is out ([#642](https://github.com/agentclientprotocol/codex-acp/issues/642)) ([59974c7](https://github.com/agentclientprotocol/codex-acp/commit/59974c7d173e4fd6ef9498fc1e91779606c2404d))
* include subagent edits in the agent file-change report ([#632](https://github.com/agentclientprotocol/codex-acp/issues/632)) ([7d07123](https://github.com/agentclientprotocol/codex-acp/commit/7d071236c66e12c20f83e4b04d7a3619fd90de2d))
* leave codex exec runs out of the session list without sessionIndex ([#639](https://github.com/agentclientprotocol/codex-acp/issues/639)) ([df75d2b](https://github.com/agentclientprotocol/codex-acp/commit/df75d2b70fe2a0540cd621ebe664883860b90c6c))
* migrate to ACP SDK 2.0 ([#649](https://github.com/agentclientprotocol/codex-acp/issues/649)) ([c8fd166](https://github.com/agentclientprotocol/codex-acp/commit/c8fd16652b55c226329fb43d58f5419798fa541b))
* publish the commands when the skills change ([#643](https://github.com/agentclientprotocol/codex-acp/issues/643)) ([a62b568](https://github.com/agentclientprotocol/codex-acp/commit/a62b56847f473a2be6c67ea779c1ef9c7f227c38))
* report structured ACP v2 failures ([#651](https://github.com/agentclientprotocol/codex-acp/issues/651)) ([5377bfe](https://github.com/agentclientprotocol/codex-acp/commit/5377bfeea1c0f0d6530441046274c7c033c82db8))
* show a Codex subagent's follow-up turn in a new subagent session ([#634](https://github.com/agentclientprotocol/codex-acp/issues/634)) ([7c761c7](https://github.com/agentclientprotocol/codex-acp/commit/7c761c7f8fb3f6166587013f5cf9eb48911d3617))
* synchronize ACP v2 foreground state ([#650](https://github.com/agentclientprotocol/codex-acp/issues/650)) ([986955a](https://github.com/agentclientprotocol/codex-acp/commit/986955aeb4bfc2dd074b4a9e3642022f3f3b38fc))
* update codex to 0.164.0 ([#666](https://github.com/agentclientprotocol/codex-acp/issues/666)) ([e227c0e](https://github.com/agentclientprotocol/codex-acp/commit/e227c0eb098437e3b2897eeb1aab5bcde5012c3e))
* wait for the compact turn to finish ([#654](https://github.com/agentclientprotocol/codex-acp/issues/654)) ([ced4c34](https://github.com/agentclientprotocol/codex-acp/commit/ced4c34368d271d61bbc81f4047813b4db387623))

## [2.2.2](https://github.com/agentclientprotocol/codex-acp/compare/v2.2.1...v2.2.2) (2026-10-10)


### Bug Fixes

* title listed sessions by name, title, summary, then preview ([#606](https://github.com/agentclientprotocol/codex-acp/issues/606)) ([90fea43](https://github.com/agentclientprotocol/codex-acp/commit/90fea43dc15a6e8e3538ecea5c96ffe55dfcc42f))

## [2.2.1](https://github.com/agentclientprotocol/codex-acp/compare/v2.2.0...v2.2.1) (2026-10-10)


### Bug Fixes

* resume a session without messages after an app-server restart ([#604](https://github.com/agentclientprotocol/codex-acp/issues/604)) ([9ac3254](https://github.com/agentclientprotocol/codex-acp/commit/9ac32543b2990574b43bb29b41e3b2b3f6fbc6a7))

## [2.2.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.1.1...v2.2.0) (2026-10-10)


### Features

* add pre-session Codex hook trust ([#588](https://github.com/agentclientprotocol/codex-acp/issues/588)) ([51aa211](https://github.com/agentclientprotocol/codex-acp/commit/51aa21123c1724db96ef3b7b2de982437e9ab4e4))
* add the AIR sessionIndex extension for fast session lists ([#590](https://github.com/agentclientprotocol/codex-acp/issues/590)) ([95bc33f](https://github.com/agentclientprotocol/codex-acp/commit/95bc33f354a2260cd65990450525b1f65bbe1e41))
* report the MCP servers that the Codex config replaces ([#587](https://github.com/agentclientprotocol/codex-acp/issues/587)) ([fbb15ad](https://github.com/agentclientprotocol/codex-acp/commit/fbb15adc6ff5a821543818e48170ee0b006a8fc7))
* show live MCP server status and reconnect from /mcp ([#579](https://github.com/agentclientprotocol/codex-acp/issues/579)) ([ca1d971](https://github.com/agentclientprotocol/codex-acp/commit/ca1d97173ad37b471d5a4e5847725a4657d34e29))
* Support custom instructions for agent sessions via meta ([#546](https://github.com/agentclientprotocol/codex-acp/issues/546)) ([51f78d6](https://github.com/agentclientprotocol/codex-acp/commit/51f78d67e46c3a96ee8d8bf4e43fc917ab21c73e))


### Bug Fixes

* report cancelled device-code sign-in as auth error instead of invalid params ([#594](https://github.com/agentclientprotocol/codex-acp/issues/594)) ([951844f](https://github.com/agentclientprotocol/codex-acp/commit/951844f87e276cc4cb1640defe7afce7068a50c0))
* update codex to 0.160.1 ([#586](https://github.com/agentclientprotocol/codex-acp/issues/586)) ([cf83291](https://github.com/agentclientprotocol/codex-acp/commit/cf83291d3f35821c89308985f8b123f0d283ae48))

## [2.1.1](https://github.com/agentclientprotocol/codex-acp/compare/v2.1.0...v2.1.1) (2026-10-01)


### Bug Fixes

* preserve attachments in imported session history ([#571](https://github.com/agentclientprotocol/codex-acp/issues/571)) ([b9fc02b](https://github.com/agentclientprotocol/codex-acp/commit/b9fc02b63e3267cb4350cab774219b947dae72da))
* send the legacy custom answer key to AIR ([#577](https://github.com/agentclientprotocol/codex-acp/issues/577)) ([56cc428](https://github.com/agentclientprotocol/codex-acp/commit/56cc4287f13453e830b0c3801fea7db2d4379044))
* show readable service error messages ([#572](https://github.com/agentclientprotocol/codex-acp/issues/572)) ([4578615](https://github.com/agentclientprotocol/codex-acp/commit/4578615599705a7a55fe7096fa90bf3c9fc1549a))

## [2.1.0](https://github.com/agentclientprotocol/codex-acp/compare/v2.0.1...v2.1.0) (2026-10-01)


### Features

* add ACP v2 support ([#552](https://github.com/agentclientprotocol/codex-acp/issues/552)) ([ba7b216](https://github.com/agentclientprotocol/codex-acp/commit/ba7b21636190a95626631c9a9226298d41d19325))


### Bug Fixes

* mark the request_user_input note as the AIR custom answer ([#570](https://github.com/agentclientprotocol/codex-acp/issues/570)) ([2283d33](https://github.com/agentclientprotocol/codex-acp/commit/2283d33800aa2558135aaf0d4ad4041ee40260f9))
* report a thread held by another Codex client as a clear error ([#564](https://github.com/agentclientprotocol/codex-acp/issues/564)) ([5065453](https://github.com/agentclientprotocol/codex-acp/commit/506545315e52c0593415d18b05dd2d3dbe527d32))
* temporarily revert ACP v2 commit ba7b216 ([#573](https://github.com/agentclientprotocol/codex-acp/issues/573)) ([e46eed1](https://github.com/agentclientprotocol/codex-acp/commit/e46eed1ef4c1b64733969c66fe54197f4356db7d))

## [2.0.1](https://github.com/agentclientprotocol/codex-acp/compare/v2.0.0...v2.0.1) (2026-09-29)


### Bug Fixes

* update codex to 0.159.0 ([#562](https://github.com/agentclientprotocol/codex-acp/issues/562)) ([9785e75](https://github.com/agentclientprotocol/codex-acp/commit/9785e75c1ffe110032b57e78ec2a2da17c2c81e2))
* update codex to 0.159.1 ([#565](https://github.com/agentclientprotocol/codex-acp/issues/565)) ([645da2a](https://github.com/agentclientprotocol/codex-acp/commit/645da2a09f1b6fdfc6e6f28e781faf033d22a0d8))

## [2.0.0](https://github.com/agentclientprotocol/codex-acp/compare/v1.13.1...v2.0.0) (2026-09-28)


### ⚠ BREAKING CHANGES

* AIR tool call contract, exact diff patches, and fixes for every client ([#530](https://github.com/agentclientprotocol/codex-acp/issues/530))

### Features

* add  _meta.mcpStartupAwaitTimeoutMs option to allow awaiting for requested MCP servers startup outcome on session start ([#517](https://github.com/agentclientprotocol/codex-acp/issues/517)) ([cf6609e](https://github.com/agentclientprotocol/codex-acp/commit/cf6609e6be2f932251a7a379a0f3d2d79efd23d0))
* AIR tool call contract, exact diff patches, and fixes for every client ([#530](https://github.com/agentclientprotocol/codex-acp/issues/530)) ([966a544](https://github.com/agentclientprotocol/codex-acp/commit/966a544bdb798de7f965df05ef66d2e3cb055364))


### Bug Fixes

* report authentication failures through ACP login flow ([#550](https://github.com/agentclientprotocol/codex-acp/issues/550)) ([2a26ee4](https://github.com/agentclientprotocol/codex-acp/commit/2a26ee44e07bdfbd6f2416a528fa2a6c18ff696d))
* resolve ACP v1 conformance failures found by acp-tck ([#536](https://github.com/agentclientprotocol/codex-acp/issues/536)) ([1cc6223](https://github.com/agentclientprotocol/codex-acp/commit/1cc62233fb6f2abde7cadd518a53de9d0826ea77))
* restore read-only mode and clarify access presets ([#480](https://github.com/agentclientprotocol/codex-acp/issues/480)) ([7fee150](https://github.com/agentclientprotocol/codex-acp/commit/7fee150a55098f7140a03907fec5f11edbe45086))
* specify correct default behavior in mcp-stratup-await-timeout.md ([#551](https://github.com/agentclientprotocol/codex-acp/issues/551)) ([bf37821](https://github.com/agentclientprotocol/codex-acp/commit/bf37821e8f3c1f1e9b6954171855a9e2579cd2c9))
* update codex to 0.157.0 ([#549](https://github.com/agentclientprotocol/codex-acp/issues/549)) ([7839796](https://github.com/agentclientprotocol/codex-acp/commit/78397963740f7263fdb8ae9178682d0fc714790e))
* update codex to 0.157.1 ([#554](https://github.com/agentclientprotocol/codex-acp/issues/554)) ([9510cf1](https://github.com/agentclientprotocol/codex-acp/commit/9510cf18248023e1e165b422416919e43776b93e))
* update codex to 0.158.0 ([#559](https://github.com/agentclientprotocol/codex-acp/issues/559)) ([59d0fb0](https://github.com/agentclientprotocol/codex-acp/commit/59d0fb0b6fd9dc85bf7c45f841f39a5225bea232))

## [1.13.1](https://github.com/agentclientprotocol/codex-acp/compare/v1.13.0...v1.13.1) (2026-09-23)


### Bug Fixes

* update codex to 0.156.1 ([#541](https://github.com/agentclientprotocol/codex-acp/issues/541)) ([761264b](https://github.com/agentclientprotocol/codex-acp/commit/761264b6323f1caffbfd75941de132cb4744a9e2))

## [1.13.0](https://github.com/agentclientprotocol/codex-acp/compare/v1.12.0...v1.13.0) (2026-09-22)


### Features

* Add experimental session notices for Codex advisories ([#532](https://github.com/agentclientprotocol/codex-acp/issues/532)) ([e4c9af6](https://github.com/agentclientprotocol/codex-acp/commit/e4c9af6f4459013e4382dd18e25e8f184b63cb33))
* Add expermental ACP session compaction updates ([#515](https://github.com/agentclientprotocol/codex-acp/issues/515)) ([6ec22f3](https://github.com/agentclientprotocol/codex-acp/commit/6ec22f39774320d759bf9ba37fc536c68766d1af))


### Bug Fixes

* prefer terminal output deltas ([#528](https://github.com/agentclientprotocol/codex-acp/issues/528)) ([71bceb1](https://github.com/agentclientprotocol/codex-acp/commit/71bceb19c20887c91df3a30a6bf930abb033ccf8))
* update codex to 0.155.0 ([#523](https://github.com/agentclientprotocol/codex-acp/issues/523)) ([d7b07c1](https://github.com/agentclientprotocol/codex-acp/commit/d7b07c1b44a28890cdf3d5450f8974a812db5ae2))
* update codex to 0.155.1 ([#525](https://github.com/agentclientprotocol/codex-acp/issues/525)) ([acc035a](https://github.com/agentclientprotocol/codex-acp/commit/acc035a7444bf7550aabcc24597ed845ba3e593b))

## [1.12.0](https://github.com/agentclientprotocol/codex-acp/compare/v1.11.0...v1.12.0) (2026-09-15)


### Features

* Add tool names to ACP tool call events ([#513](https://github.com/agentclientprotocol/codex-acp/issues/513)) ([e46df48](https://github.com/agentclientprotocol/codex-acp/commit/e46df48fe7e54f2a4073cb11f9e24f1a223fc9e6))


### Bug Fixes

* improve request_user_input elicitation forms ([#299](https://github.com/agentclientprotocol/codex-acp/issues/299)) ([472e60e](https://github.com/agentclientprotocol/codex-acp/commit/472e60e4e99234c47c6de67a6d9cc8a71ebda47e))
* update codex to 0.154.0 ([#494](https://github.com/agentclientprotocol/codex-acp/issues/494)) ([a24ebc4](https://github.com/agentclientprotocol/codex-acp/commit/a24ebc4f35e6e800b37ddc59c58e58abe7cf8a5c))


### Performance Improvements

* derive file change reports from turn diffs ([#518](https://github.com/agentclientprotocol/codex-acp/issues/518)) ([caddefe](https://github.com/agentclientprotocol/codex-acp/commit/caddefe56ff55a3f0827aa8ad60d03779f168425))

## [1.11.0](https://github.com/agentclientprotocol/codex-acp/compare/v1.10.0...v1.11.0) (2026-09-09)


### Features

* advertise recommended model and reasoning effort ([#491](https://github.com/agentclientprotocol/codex-acp/issues/491)) ([649b63c](https://github.com/agentclientprotocol/codex-acp/commit/649b63cbcd033f626676c5189a0db3b1166195b0))
* simplify GPT model display names ([#493](https://github.com/agentclientprotocol/codex-acp/issues/493)) ([df025c7](https://github.com/agentclientprotocol/codex-acp/commit/df025c73ba02d9e35d728aa81a0fbb3b13f4c8fb))


### Bug Fixes

* finalize standalone MCP elicitation permission requests ([#471](https://github.com/agentclientprotocol/codex-acp/issues/471)) ([7c374bc](https://github.com/agentclientprotocol/codex-acp/commit/7c374bc9ce6808d278c5d47887fb6a7ad1e65b28))
* paginate thread history when forking and loading sessions ([#481](https://github.com/agentclientprotocol/codex-acp/issues/481)) ([1a3c01e](https://github.com/agentclientprotocol/codex-acp/commit/1a3c01e8ca317f83e3b60bc5632cf052882bea15))

## [1.10.0](https://github.com/agentclientprotocol/codex-acp/compare/v1.9.0...v1.10.0) (2026-09-04)


### Features

* expose background terminals as async tasks ([#460](https://github.com/agentclientprotocol/codex-acp/issues/460)) ([e31c8c3](https://github.com/agentclientprotocol/codex-acp/commit/e31c8c369ec74f551d017d09abdb6d04d926dcab))


### Bug Fixes

* update codex to 0.153.3 ([#476](https://github.com/agentclientprotocol/codex-acp/issues/476)) ([b9f1386](https://github.com/agentclientprotocol/codex-acp/commit/b9f1386e0d14e1322dca5b6574146f8faa6ecea6))

## [1.9.0](https://github.com/agentclientprotocol/codex-acp/compare/v1.8.0...v1.9.0) (2026-09-04)


### Features

* report the agent's auth identity over ACP (authStatus extension) ([#467](https://github.com/agentclientprotocol/codex-acp/issues/467)) ([fe696b0](https://github.com/agentclientprotocol/codex-acp/commit/fe696b0a12b20a2d4dbfab68ff703a5adb7fe38c))


### Bug Fixes

* report complete status usage and limits ([#463](https://github.com/agentclientprotocol/codex-acp/issues/463)) ([5552cef](https://github.com/agentclientprotocol/codex-acp/commit/5552cef60fd60d3c7f8ad2ae8cefea401addeb37))
* update codex to 0.153.2 ([#469](https://github.com/agentclientprotocol/codex-acp/issues/469)) ([6cd7048](https://github.com/agentclientprotocol/codex-acp/commit/6cd7048e55195aea5bc7ce618f4c13fb9e9378f9))

## [1.8.0](https://github.com/agentclientprotocol/codex-acp/compare/v1.7.0...v1.8.0) (2026-09-01)


### Features

* AI session title generation and /rename command ([#392](https://github.com/agentclientprotocol/codex-acp/issues/392)) ([4823131](https://github.com/agentclientprotocol/codex-acp/commit/4823131475b3b0d996ccc305e49dcf9fdaa6ee52))
* support ACP session forks ([#435](https://github.com/agentclientprotocol/codex-acp/issues/435)) ([69ca755](https://github.com/agentclientprotocol/codex-acp/commit/69ca755d9878238aecf0737c0e4568b3bab37be2))


### Bug Fixes

* **LLM-25012:** OAuth2 Authentication for MCP Server Connections ([#452](https://github.com/agentclientprotocol/codex-acp/issues/452)) ([06765be](https://github.com/agentclientprotocol/codex-acp/commit/06765be12a7303048722946ece6c2a3b1695e28d))
* update codex to 0.152.0 ([#455](https://github.com/agentclientprotocol/codex-acp/issues/455)) ([d70e380](https://github.com/agentclientprotocol/codex-acp/commit/d70e3809e7beed8a1c51c59ee206f53d8d9df690))

## [1.7.0](https://github.com/agentclientprotocol/codex-acp/compare/v1.6.2...v1.7.0) (2026-08-27)


### Features

* add ACP v1 permission presentation ([#405](https://github.com/agentclientprotocol/codex-acp/issues/405)) ([8ff9e67](https://github.com/agentclientprotocol/codex-acp/commit/8ff9e67f79335345ce53b3157b3d690c191ea027))
* add native ACP subagent sessions ([#419](https://github.com/agentclientprotocol/codex-acp/issues/419)) ([6067b7f](https://github.com/agentclientprotocol/codex-acp/commit/6067b7f48fe37db82b6ddb9d596a4a4d8cb8a2e4))
* expose permission mode kinds ([#430](https://github.com/agentclientprotocol/codex-acp/issues/430)) ([50f69e5](https://github.com/agentclientprotocol/codex-acp/commit/50f69e57ca761ccafd2ca29de7fb591068277516))


### Bug Fixes

* report AIR file changes from audit turns ([a2152e2](https://github.com/agentclientprotocol/codex-acp/commit/a2152e2d337291ca2f8dd7f9cc8b68a2355ce955))
* send elicitation complete event for device authentication ([#421](https://github.com/agentclientprotocol/codex-acp/issues/421)) ([6b01a28](https://github.com/agentclientprotocol/codex-acp/commit/6b01a28c4706762a9663914845c51cd605cde339))
* suppress late session updates after close ([#418](https://github.com/agentclientprotocol/codex-acp/issues/418)) ([ae048a6](https://github.com/agentclientprotocol/codex-acp/commit/ae048a66e485bae5184cb87ae75fcfa1549b69d5))

## [1.6.2](https://github.com/agentclientprotocol/codex-acp/compare/v1.6.1...v1.6.2) (2026-08-19)


### Bug Fixes

* right-size the apt timeouts so a slow mirror still finishes ([86e0772](https://github.com/agentclientprotocol/codex-acp/commit/86e0772204a07d6fc4a8853c523ceb5006431f88))

## [1.6.1](https://github.com/agentclientprotocol/codex-acp/compare/v1.6.0...v1.6.1) (2026-08-19)


### Bug Fixes

* kill stalled apt from outside and serialize the unit suite ([51e011f](https://github.com/agentclientprotocol/codex-acp/commit/51e011fef27b812b238bf29c2a815f8ad149fa87))

## [1.6.0](https://github.com/agentclientprotocol/codex-acp/compare/v1.5.1...v1.6.0) (2026-08-19)


### Features

* harden release pipeline against hangs and e2e flakes ([#413](https://github.com/agentclientprotocol/codex-acp/issues/413)) ([39af81c](https://github.com/agentclientprotocol/codex-acp/commit/39af81c29b79a85f878db096f9cb593b6d1c7429))

## [1.5.1](https://github.com/agentclientprotocol/codex-acp/compare/v1.5.0...v1.5.1) (2026-08-19)


### Bug Fixes

* update codex to 0.148.0 ([#410](https://github.com/agentclientprotocol/codex-acp/issues/410)) ([3616954](https://github.com/agentclientprotocol/codex-acp/commit/3616954dc0e24af83b512adb618d7acbc5b98de5))

## [1.5.0](https://github.com/agentclientprotocol/codex-acp/compare/v1.4.0...v1.5.0) (2026-08-17)


### Features

* switch providers for loaded Codex sessions ([#404](https://github.com/agentclientprotocol/codex-acp/issues/404)) ([47b57da](https://github.com/agentclientprotocol/codex-acp/commit/47b57da5641a04df9aeeedc254a3aef53a9497da))

## [1.4.0](https://github.com/agentclientprotocol/codex-acp/compare/v1.3.0...v1.4.0) (2026-08-16)


### Features

* report changed files to AIR ([#403](https://github.com/agentclientprotocol/codex-acp/issues/403)) ([e305394](https://github.com/agentclientprotocol/codex-acp/commit/e305394d3f001f21e600597f41a3bee3d4530762))

## [1.3.0](https://github.com/agentclientprotocol/codex-acp/compare/v1.2.0...v1.3.0) (2026-08-14)


### Features

* add versioned context compaction metadata ([#396](https://github.com/agentclientprotocol/codex-acp/issues/396)) ([c4a9311](https://github.com/agentclientprotocol/codex-acp/commit/c4a9311f60a638e3a4b03a475afff1d7678e594f))
* align typed session failures with AIR protocol ([#393](https://github.com/agentclientprotocol/codex-acp/issues/393)) ([e4fb92f](https://github.com/agentclientprotocol/codex-acp/commit/e4fb92fffd8b8b9db9b40591ccbdb375c9f3f525))


### Bug Fixes

* Restore native provider state after overrides ([#400](https://github.com/agentclientprotocol/codex-acp/issues/400)) ([90ed600](https://github.com/agentclientprotocol/codex-acp/commit/90ed60077a928a02ce795a35c90c2ed3a8af381e))

## [1.2.0](https://github.com/agentclientprotocol/codex-acp/compare/v1.1.14...v1.2.0) (2026-08-11)


### Features

* expose typed session failures for AIR ([#383](https://github.com/agentclientprotocol/codex-acp/issues/383)) ([54987e1](https://github.com/agentclientprotocol/codex-acp/commit/54987e1c4a4f878af9afad96ec8b6b0b48c7045e))


### Bug Fixes

* normalize cwd filters for Windows sessions ([#377](https://github.com/agentclientprotocol/codex-acp/issues/377)) ([145ebba](https://github.com/agentclientprotocol/codex-acp/commit/145ebba5d2030b4aa6d19cbb89d190b7b498d454))
