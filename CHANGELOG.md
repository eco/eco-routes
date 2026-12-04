## 3.0.0 (2026-12-04)

* feat(chain): add IntentChainer for runtime-amount intent chaining (#438) ([e2e3975](https://github.com/eco/eco-routes/commit/e2e3975)), closes [#438](https://github.com/eco/eco-routes/issues/438) [eco-routes-svm#89](https://github.com/eco-routes-svm/issues/89)
* feat(deploy): admit an existing CCIPProver as an AggregatorProver member (#456) ([b195b55](https://github.com/eco/eco-routes/commit/b195b55)), closes [#456](https://github.com/eco/eco-routes/issues/456)
* feat(deploy): admit PolymerProver as an AggregatorProver member (#448) ([aa9bd12](https://github.com/eco/eco-routes/commit/aa9bd12)), closes [#448](https://github.com/eco/eco-routes/issues/448) [#453](https://github.com/eco/eco-routes/issues/453)
* feat(prover): add CCTPProver over Circle CCTP V2 generic messages (#453) ([ab7137e](https://github.com/eco/eco-routes/commit/ab7137e)), closes [#453](https://github.com/eco/eco-routes/issues/453)
* feat(tron): deploy scripts for the next-gen Tron HyperProver, PolymerProver and AggregatorProver (#4 ([46e3e52](https://github.com/eco/eco-routes/commit/46e3e52)), closes [#457](https://github.com/eco/eco-routes/issues/457) [#479](https://github.com/eco/eco-routes/issues/479)
* feat(prover)!: born-locked LayerZeroProver and its Tron deploy (#447) ([a885b6d](https://github.com/eco/eco-routes/commit/a885b6d)), closes [#447](https://github.com/eco/eco-routes/issues/447)
* refactor(contracts): give each deployable contract its own version (#483) ([84dff48](https://github.com/eco/eco-routes/commit/84dff48)), closes [#483](https://github.com/eco/eco-routes/issues/483)
* chore(chain): deploy V5 to Zero with a fixed CREATE3 salt and record V5 (#482) ([a70fcd0](https://github.com/eco/eco-routes/commit/a70fcd0)), closes [#482](https://github.com/eco/eco-routes/issues/482)
* chore(chain): record IntentChainer V4 deployment on Arc (#478) ([cb2c631](https://github.com/eco/eco-routes/commit/cb2c631)), closes [#478](https://github.com/eco/eco-routes/issues/478)
* chore(deps): bump amannn/action-semantic-pull-request (#476) ([283ce9b](https://github.com/eco/eco-routes/commit/283ce9b)), closes [#476](https://github.com/eco/eco-routes/issues/476)
* chore(deps): bump the major group across 1 directory with 13 updates (#470) ([b5b70b5](https://github.com/eco/eco-routes/commit/b5b70b5)), closes [#470](https://github.com/eco/eco-routes/issues/470)
* chore(deps): bump the major group across 1 directory with 4 updates (#424) ([7f44a44](https://github.com/eco/eco-routes/commit/7f44a44)), closes [#424](https://github.com/eco/eco-routes/issues/424)
* chore(deps): bump the minor-and-patch group across 1 directory with 16 updates (#449) ([5643a20](https://github.com/eco/eco-routes/commit/5643a20)), closes [#449](https://github.com/eco/eco-routes/issues/449)
* chore(deps): bump the minor-and-patch group with 2 updates (#474) ([aa17b84](https://github.com/eco/eco-routes/commit/aa17b84)), closes [#474](https://github.com/eco/eco-routes/issues/474)
* chore(deps): bump the minor-and-patch group with 2 updates (#477) ([e410a3e](https://github.com/eco/eco-routes/commit/e410a3e)), closes [#477](https://github.com/eco/eco-routes/issues/477)
* chore(deps): bump the minor-and-patch group with 3 updates (#462) ([aeb61e7](https://github.com/eco/eco-routes/commit/aeb61e7)), closes [#462](https://github.com/eco/eco-routes/issues/462)
* chore(deps): bump the minor-and-patch group with 3 updates (#475) ([caa289b](https://github.com/eco/eco-routes/commit/caa289b)), closes [#475](https://github.com/eco/eco-routes/issues/475)
* chore(deps): bump the minor-and-patch group with 4 updates (#472) ([9f93092](https://github.com/eco/eco-routes/commit/9f93092)), closes [#472](https://github.com/eco/eco-routes/issues/472)
* test(chain): reduce rollback fixture stack pressure (#473) ([f3ce524](https://github.com/eco/eco-routes/commit/f3ce524)), closes [#473](https://github.com/eco/eco-routes/issues/473)

### BREAKING CHANGE

* the constructor drops the delegate argument and takes a trailing LayerZeroConfig; revokeDelegation(), NotDelegate, DelegateCannotBeZeroAddress and DelegationRevoked are removed. Deploy.s.sol reads the config from LAYERZERO_SEND_LIBRARY, LAYERZERO_RECEIVE_LIBRARY, LAYERZERO_EXECUTOR, LAYERZERO_MAX_MESSAGE_SIZE, LAYERZERO_REQUIRED_DVNS, LAYERZERO_SEND_CONFIRMATIONS and LAYERZERO_RECEIVE_CONFIRMATIONS; LAYERZERO_DELEGATE is gone.

LayerZeroProverFork.t.sol (skipped unless LZ_FORK_RPC_URL is set) deploys against Base's real EndpointV2/ULN302 with 22 remotes: every pathway reads back exactly, the deployer, an outsider and address(0) cannot reconfigure, and deploy gas is ~10.1M.

Claude-Session: https://claude.ai/code/session_01G1JaGEXpPqAzjs64g21uhs

* feat(tron): deploy the born-locked Tron LayerZeroProver (PAR-503)

The Tron deploy builds the new constructor: no delegate, plus a LayerZeroConfig from the policy's Tron entry (libraries, executor, required DVNs sorted ascending, Tron's confirmations for sends) and each origin's confirmations for receives, in domain order. Planned EVM chains are part of the domain map like any other. --delegate is gone, and the post-deploy check now requires the endpoint delegate to be the prover itself.

Claude-Session: https://claude.ai/code/session_01G1JaGEXpPqAzjs64g21uhs

* feat(prover)!: pin the executor maxMessageSize per pathway (PAR-503)

LayerZeroConfig.maxMessageSize becomes maxMessageSizes, one cap per
domain in domainConfig order, so a non-EVM destination can take a
smaller batch than the 10000-byte EVM cap.

Solana needs it: the LayerZero executor delivers each message in one
Solana transaction, and every (intentHash, claimant) pair adds about
95 bytes. On devnet 6 pairs built a 1142-byte transaction and were
delivered; 7 built 1227 bytes, over the executor's 1220-byte limit,
and stalled after DVN verification. The Solana pathway is therefore
pinned at 392 bytes (8-byte chain ID + 6 pairs). SendUln302 enforces
the cap when quoting, so an oversized batch reverts at prove time
instead of being verified and then failing delivery.

Deploy.s.sol reads LAYERZERO_MAX_MESSAGE_SIZES as eid:size pairs that
must name exactly the LAYERZERO_DOMAIN_CONFIG domains, and the Tron
scripts take an optional per-chain maxMessageSize from the policy file.
The mainnet fork test pins Solana at 392 and checks that 7 proofs
revert at quote while EVM destinations keep 10000.

Claude-Session: https://claude.ai/code/session_01G1JaGEXpPqAzjs64g21uhs

* refactor(deploy): validate aggregator members through AddressConverter

Carries the PAR-519 review follow-ups that missed #433's squash merge:
validate and convert AGGREGATOR_PROVER_MEMBERS through AddressConverter,
build the provenIntents probe with abi.encodeCall, correct the
AggregatorProver.provenIntents NatSpec (no runtime code-length guard;
list everything the deploy validator probes), and say it is the
20-byte form that gets left-padded in .env.example and
scripts/README.md.

The original commit also moved the PRIVATE_KEY read ahead of the
LAYERZERO_DELEGATE default; that part is dropped because this branch
removes LAYERZERO_DELEGATE. No contract logic changes.

Claude-Session: https://claude.ai/code/session_01G1JaGEXpPqAzjs64g21uhs

* test(prover): cover short LayerZero per-domain lists and an empty domain map

Adds the inverse length-mismatch cases (fewer maxMessageSizes /
receiveConfirmations than domains) to the constructor tests, and an
empty LAYERZERO_DOMAIN_CONFIG case to DeployLayerZeroConfigTest.

Claude-Session: https://claude.ai/code/session_0145ckGTGioWNtjkQaBNiZC8

* fix(tron): treat a code_hash-only contract as deployed on a LayerZero prover rerun

Tron's getcontract omits bytecode for a contract created by the CREATE2 factory and returns only code_hash, so a rerun fell through to a second paid deploy instead of verifying. Extract the deploy-or-verify step and cover the rerun with a test that asserts nothing is built, signed or broadcast.
## 2.12.0 (2026-09-29)

* feat: add proven cancellation for fast permissionless refunds (#443) ([b57b222](https://github.com/eco/eco-routes/commit/b57b222)), closes [#443](https://github.com/eco/eco-routes/issues/443)
## 2.11.0 (2026-09-26)

* fix(prover): preserve native-aliased route token balances (#444) ([e456ef0](https://github.com/eco/eco-routes/commit/e456ef0)), closes [#444](https://github.com/eco/eco-routes/issues/444)
* feat(prover): add AggregatorProver, a 1-of-N union prover (#433) ([49de5bb](https://github.com/eco/eco-routes/commit/49de5bb)), closes [#433](https://github.com/eco/eco-routes/issues/433) [hi#level](https://github.com/hi/issues/level)
* feat(prover): validate Polymer proofs of Solana logs in PolymerProver (#442) ([fb1848d](https://github.com/eco/eco-routes/commit/fb1848d)), closes [#442](https://github.com/eco/eco-routes/issues/442)
## 2.10.0 (2026-08-04)

* fix(erc7683): bind gasless order.user to reward.creator in openFor (#421) ([84f9d88](https://github.com/eco/eco-routes/commit/84f9d88)), closes [#421](https://github.com/eco/eco-routes/issues/421)
* fix(funding): attempt every reward leg and honor Permit2 expiration (#422) ([c8603d0](https://github.com/eco/eco-routes/commit/c8603d0)), closes [#422](https://github.com/eco/eco-routes/issues/422)
* fix(intent-source): refund excess native in fundFor/publishAndFundFor (Octane V1) (#416) ([e5d4ad4](https://github.com/eco/eco-routes/commit/e5d4ad4)), closes [#416](https://github.com/eco/eco-routes/issues/416) [#416](https://github.com/eco/eco-routes/issues/416) [#416](https://github.com/eco/eco-routes/issues/416) [#420](https://github.com/eco/eco-routes/issues/420)
* fix(intent-source): treat codeless prover as no-proof so refunds don't brick (#419) ([52b40d1](https://github.com/eco/eco-routes/commit/52b40d1)), closes [#419](https://github.com/eco/eco-routes/issues/419)
* fix(local-prover): return forwarded native value to the prove() caller (#427) ([095650d](https://github.com/eco/eco-routes/commit/095650d)), closes [#427](https://github.com/eco/eco-routes/issues/427) [#427](https://github.com/eco/eco-routes/issues/427) [#418](https://github.com/eco/eco-routes/issues/418)
* fix(prover): failure-tolerant native refunds; refund trapped Polymer value (Octane V9) (#418) ([539ee55](https://github.com/eco/eco-routes/commit/539ee55)), closes [#418](https://github.com/eco/eco-routes/issues/418) [#418](https://github.com/eco/eco-routes/issues/418)
* fix(vault): keep Funded transition status-monotonic vs permit reentrancy (Octane V8) (#420) ([98451f0](https://github.com/eco/eco-routes/commit/98451f0)), closes [#420](https://github.com/eco/eco-routes/issues/420) [#420](https://github.com/eco/eco-routes/issues/420) [#420](https://github.com/eco/eco-routes/issues/420) [#422](https://github.com/eco/eco-routes/issues/422)
* docs(erc7683): document at-least-once Open/IntentPublished semantics (#426) ([7f97c42](https://github.com/eco/eco-routes/commit/7f97c42)), closes [#426](https://github.com/eco/eco-routes/issues/426)
* Merge commit from fork ([83afaec](https://github.com/eco/eco-routes/commit/83afaec))
* feat: per-deployment native/ERC20 alias support in recovery + reward validation (#409) ([b3eb0b3](https://github.com/eco/eco-routes/commit/b3eb0b3)), closes [#409](https://github.com/eco/eco-routes/issues/409)
* feat(erc7683): accept ERC-1271 signatures in gasless openFor (Octane V11) (#417) ([d6efc3a](https://github.com/eco/eco-routes/commit/d6efc3a)), closes [#417](https://github.com/eco/eco-routes/issues/417) [#417](https://github.com/eco/eco-routes/issues/417) [#417](https://github.com/eco/eco-routes/issues/417) [#421](https://github.com/eco/eco-routes/issues/421) [hi#s](https://github.com/hi/issues/s)
* chore: add maschad to repository-owners reviewer group (#428) ([9003fe3](https://github.com/eco/eco-routes/commit/9003fe3)), closes [#428](https://github.com/eco/eco-routes/issues/428)
* chore(release): 2.10.0 [skip ci] (#414) ([13fa2fe](https://github.com/eco/eco-routes/commit/13fa2fe)), closes [#414](https://github.com/eco/eco-routes/issues/414)
* ci: release-PR bridge (release without pushing to main) (#415) ([c06c4ac](https://github.com/eco/eco-routes/commit/c06c4ac)), closes [#415](https://github.com/eco/eco-routes/issues/415)
# [2.10.0](https://github.com/eco/eco-routes/compare/v2.9.0...v2.10.0) (2026-07-14)


### Features

* per-deployment native/ERC20 alias support in recovery + reward validation ([#409](https://github.com/eco/eco-routes/issues/409)) ([b3eb0b3](https://github.com/eco/eco-routes/commit/b3eb0b355502d363398e69389994076a81886d81))

## [2.1.11](https://github.com/eco/eco-routes/compare/v2.1.10...v2.1.11) (2025-05-20)


### Bug Fixes

* adding optional salt to deploy salt generation ([208aa24](https://github.com/eco/eco-routes/commit/208aa24d1648befca90145a92ca9635bd2508ed0))

## [2.1.10](https://github.com/eco/eco-routes/compare/v2.1.9...v2.1.10) (2025-05-20)


### Bug Fixes

* update to 2.1.9 for beta branch ([ff0ef95](https://github.com/eco/eco-routes/commit/ff0ef95f9857209a3755ad875b9d00bd182ee8c0))

## [2.1.9](https://github.com/eco/eco-routes/compare/v2.1.7...66531ff844339087beaf8be07f6958268278120c) (2025-05-20)


### Bug Fixes

* tests ([31be625](https://github.com/eco/eco-routes/commit/31be6250692c945049687c17ac72e1ea8badf5bb))

## [2.1.7](https://github.com/eco/eco-routes/compare/v2.1.6...v2.1.7) (2025-05-20)


### Bug Fixes

* remove semantic changelog file from prettier ([f8b9faa](https://github.com/eco/eco-routes/commit/f8b9faa6263c48c8bea2e60bbd493c44d5b00815))

## [2.1.6](https://github.com/eco/eco-routes/compare/v2.1.5...v2.1.6) (2025-05-20)


### Bug Fixes

* update version ([0fb94f4](https://github.com/eco/eco-routes/commit/0fb94f42ec69233e902d1de51e379d260f2361f4))

# [2.1.0](https://github.com/eco/eco-routes/compare/v2.0.5...v2.1.5) (2025-05-20)


### Bug Fixes

* 2.1.5 deploy ([40a76dd](https://github.com/eco/eco-routes/commit/40a76dd5c4220e9ef00c6482039ef859c045733c))
* changelog ([7f2c360](https://github.com/eco/eco-routes/commit/7f2c360a8e945325459d4b981fd8cdb5ba813573))
* deploy metaprover bytecode for that contract ([480e9c8](https://github.com/eco/eco-routes/commit/480e9c8951e3f63bb8fe6d37252c825edf78e625))
* fix the release verification ([8eb6675](https://github.com/eco/eco-routes/commit/8eb6675f1a5c6681ad27d469a4125268c5e75e21))
* fixing release ([48faf41](https://github.com/eco/eco-routes/commit/48faf41c8b3151f0e5155f12aca347a4cfe7b130))
* force release ([636ab44](https://github.com/eco/eco-routes/commit/636ab4462447661ce06da1325e1680f8188cfc0d))
* force release ([3fcdca7](https://github.com/eco/eco-routes/commit/3fcdca79e54c4efecd0963a9a54fde8cb8a89ccb))
* linter ([0ecc23a](https://github.com/eco/eco-routes/commit/0ecc23a54c8a490837c2ac69d5ed6dcc6d347097))
* merge aws config pull with release, and fix the scripts that read the env variable ([0f00a96](https://github.com/eco/eco-routes/commit/0f00a96444d9fb5ac9ea1cb911c6790cb3be4f49)), closes [#222](https://github.com/eco/eco-routes/issues/222) [#208](https://github.com/eco/eco-routes/issues/208) [#204](https://github.com/eco/eco-routes/issues/204) [#102](https://github.com/eco/eco-routes/issues/102) [#103](https://github.com/eco/eco-routes/issues/103) [#105](https://github.com/eco/eco-routes/issues/105) [#107](https://github.com/eco/eco-routes/issues/107) [#111](https://github.com/eco/eco-routes/issues/111) [#110](https://github.com/eco/eco-routes/issues/110) [#113](https://github.com/eco/eco-routes/issues/113) [#116](https://github.com/eco/eco-routes/issues/116) [#117](https://github.com/eco/eco-routes/issues/117) [#118](https://github.com/eco/eco-routes/issues/118) [#119](https://github.com/eco/eco-routes/issues/119) [#112](https://github.com/eco/eco-routes/issues/112) [#120](https://github.com/eco/eco-routes/issues/120) [#121](https://github.com/eco/eco-routes/issues/121) [#122](https://github.com/eco/eco-routes/issues/122) [#123](https://github.com/eco/eco-routes/issues/123) [#124](https://github.com/eco/eco-routes/issues/124) [#125](https://github.com/eco/eco-routes/issues/125) [#126](https://github.com/eco/eco-routes/issues/126) [#131](https://github.com/eco/eco-routes/issues/131) [#132](https://github.com/eco/eco-routes/issues/132) [#134](https://github.com/eco/eco-routes/issues/134) [#108](https://github.com/eco/eco-routes/issues/108) [#109](https://github.com/eco/eco-routes/issues/109)
* merge aws config pull with release, and fix the scripts that read the env variable ([97c7905](https://github.com/eco/eco-routes/commit/97c7905b7bb479a891836615affa59d01a338498))
* push release ([208839a](https://github.com/eco/eco-routes/commit/208839adbb3f037bb64b2767ae461a294a380183))
* semantic deploy tags and verification ([a90adb0](https://github.com/eco/eco-routes/commit/a90adb0431549cec11470cc304531036d40f49e3))
* update ([b6c8798](https://github.com/eco/eco-routes/commit/b6c879899bd8a798dbe305422b9c21113c7cb6bc))
* update ([91764b5](https://github.com/eco/eco-routes/commit/91764b5311d54b50901cf77e36b53602dcfb4661))
* update ([22a06f2](https://github.com/eco/eco-routes/commit/22a06f213af67470694a8616c5b679305c6fc2fc))


### Features

* update release verification ([32cbe01](https://github.com/eco/eco-routes/commit/32cbe0186c451747958c016c6919cde92d5a5a89))

# [2.1.5](https://github.com/eco/eco-routes/compare/v1.19.2-beta...d223c56ac0be194004ede1497e5971e880661710) (2025-05-12)

### Features

- set version to 2.1.5
