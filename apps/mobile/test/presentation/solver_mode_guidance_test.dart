import 'dart:io';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:xiangqi_solver/core/errors/failure.dart';
import 'package:xiangqi_solver/core/network/api_result.dart';
import 'package:xiangqi_solver/core/network/dio_client.dart';
import 'package:xiangqi_solver/core/platform/native_solver_event.dart';
import 'package:xiangqi_solver/core/remote_config/remote_config.dart';
import 'package:xiangqi_solver/features/history/data/history_repository.dart';
import 'package:xiangqi_solver/features/history/domain/history_entry.dart';
import 'package:xiangqi_solver/features/monetization/data/billing_service.dart';
import 'package:xiangqi_solver/features/monetization/presentation/wallet_providers.dart';
import 'package:xiangqi_solver/features/solver/data/analysis_api.dart';
import 'package:xiangqi_solver/features/solver/data/analysis_repository.dart';
import 'package:xiangqi_solver/features/solver/domain/analysis_result.dart';
import 'package:xiangqi_solver/features/solver/domain/board_state.dart';
import 'package:xiangqi_solver/features/solver/domain/solver_enums.dart';
import 'package:xiangqi_solver/features/solver/presentation/providers/solver_providers.dart';

import '../support/fake_native_solver.dart';
import '../support/remote_config_test_override.dart';
import '../support/sample_results.dart';

/// A backend that answers every picture with the same [failure].
class _FailingRepo extends AnalysisRepository {
  _FailingRepo(this.failure) : super(AnalysisApi(DioClient()));

  final Failure failure;

  @override
  Future<ApiResult<AnalysisResult>> analyzeScreenshotStreamed(
    File screenshot, {
    AiProvider? provider,
    SideToMove? sideToMove,
    String? language,
    EngineOptions options = const EngineOptions(),
    required void Function(BoardState board) onBoard,
  }) async => ApiResult.failure(failure);
}

class _FakeBilling extends BillingService {
  @override
  Future<bool> init(Iterable<String> productIds) async => false;
}

/// What the floating overlay tells someone who is new to Solver Mode, or whose
/// analysis failed. (Without an app root, the texts are the English ones.)
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  Future<({ProviderContainer container, FakeNativeSolver native})> boot({
    Failure? failure,
    int hints = 5,
    bool rewardedAds = false,
    bool analyzedBefore = false,
  }) async {
    SharedPreferences.setMockInitialValues({'hints.seeded': true, 'hints.balance': hints});
    final prefs = await SharedPreferences.getInstance();
    if (analyzedBefore) {
      await HistoryRepository(prefs).add(HistoryEntry.fromResult(openingResult()));
    }
    final native = FakeNativeSolver()
      ..overlayGranted = true
      ..captureGranted = true;
    final container = ProviderContainer(
      overrides: [
        sharedPreferencesProvider.overrideWithValue(prefs),
        nativeSolverProvider.overrideWithValue(native),
        billingServiceProvider.overrideWithValue(_FakeBilling()),
        remoteConfigOverrideWith(RemoteConfig.defaults.copyWith(rewardedAds: rewardedAds)),
        if (failure != null)
          analysisRepositoryProvider.overrideWithValue(_FailingRepo(failure)),
      ],
    );
    addTearDown(container.dispose);
    return (container: container, native: native);
  }

  group('the tip beside the floating button', () {
    test('tells someone without an analysis yet to open their game first', () async {
      final (:container, :native) = await boot();
      await container.read(solverModeProvider.notifier).start();
      expect(native.startTips, [
        (title: 'Open your game first', detail: 'Then tap this button to see the best move.'),
      ]);
    });

    test('is left out once there is an analysis', () async {
      final (:container, :native) = await boot(analyzedBefore: true);
      await container.read(solverModeProvider.notifier).start();
      expect(native.startTips, [null]);
    });
  });

  test('a tap on the floating button leaves no message for when the app opens', () async {
    final (:container, :native) = await boot();
    container.read(solverModeProvider);
    native.emit(const OverlayActionAnalyzeEvent());
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(container.read(solverModeProvider).isBusy, isTrue);
    expect(container.read(solverModeProvider).message, isNull);
  });

  group('the panel after a failed analysis', () {
    Future<({String title, String? detail, String kind})> panelFor(
      ({ProviderContainer container, FakeNativeSolver native}) app,
    ) async {
      await app.container
          .read(analysisProvider.notifier)
          .analyzeScreenshot(File('/tmp/none.png'));
      return app.native.overlayTexts.last;
    }

    test('says to open the game when the picture has no board, and costs no hint', () async {
      final app = await boot(
        failure: const ServerFailure('From the server.', code: 'NO_BOARD_DETECTED'),
      );
      expect(await panelFor(app), (
        title: 'No board in the picture',
        detail: 'Open your game first, then tap this button.',
        kind: 'error',
      ));
      expect(app.container.read(walletProvider), 5);
    });

    test('says where to get more hints when they are used up', () async {
      final app = await boot(hints: 0);
      expect(await panelFor(app), (
        title: "You're out of hints",
        detail: 'Open Xiangqi Strategist to get more.',
        kind: 'error',
      ));
    });

    test('shows the reason for anything else', () async {
      final app = await boot(failure: const NetworkFailure('Cannot reach the server.'));
      expect(await panelFor(app), (
        title: 'Analysis failed',
        detail: 'Cannot reach the server.',
        kind: 'error',
      ));
    });
  });

  for (final (rewardedAds, message) in [
    (false, 'Buy more to keep analyzing.'),
    (true, 'Watch an ad or buy a pack to keep analyzing.'),
  ]) {
    test('out of hints mentions ads only while they are on (on: $rewardedAds)', () async {
      final (:container, native: _) = await boot(hints: 0, rewardedAds: rewardedAds);
      await container
          .read(analysisProvider.notifier)
          .analyzeScreenshot(File('/tmp/none.png'));
      final status = container.read(analysisProvider) as AnalysisError;
      expect(status.failure.isOutOfHints, isTrue);
      expect(status.failure.message, message);
    });
  }
}
