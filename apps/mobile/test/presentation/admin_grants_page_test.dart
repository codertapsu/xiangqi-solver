import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:xiangqi_solver/core/security/secure_key_store.dart';
import 'package:xiangqi_solver/features/admin/data/admin_api.dart';
import 'package:xiangqi_solver/features/admin/presentation/admin_grants_page.dart';
import 'package:xiangqi_solver/features/admin/presentation/admin_providers.dart';
import 'package:xiangqi_solver/l10n/gen/app_localizations.dart';

/// Admin API that answers a fixed grant list without the network.
class _FakeAdminApi extends AdminApi {
  _FakeAdminApi(this.grants) : super(Dio(), SecureKeyStore());

  final Map<String, AdminGrant> grants;

  @override
  Future<Map<String, AdminGrant>> getGrants() async => grants;
}

void main() {
  group('AdminGrant', () {
    test('reads the details the admin API answers', () {
      final grant = AdminGrant.fromJson({
        'hints': 40,
        'setAt': '2026-12-13T08:00:00.000Z',
        'deliveredAt': '2026-12-13T09:00:00.000Z',
      });
      expect(grant.hints, 40);
      expect(grant.setAt, DateTime.utc(2026, 12, 13, 8));
      expect(grant.deliveredAt, DateTime.utc(2026, 12, 13, 9));
      expect(grant.isWaiting, isFalse);
    });

    test('is waiting until a delivery at or after its save', () {
      final saved = DateTime.utc(2026, 12, 13, 8);
      expect(AdminGrant(hints: 1, setAt: saved).isWaiting, isTrue);
      expect(
        AdminGrant(hints: 1, setAt: saved, deliveredAt: DateTime.utc(2026, 12, 12)).isWaiting,
        isTrue,
        reason: 'delivered before it was saved again',
      );
      expect(AdminGrant(hints: 1, setAt: saved, deliveredAt: saved).isWaiting, isFalse);
      expect(AdminGrant.fromJson({'hints': 12}).isWaiting, isFalse, reason: 'reinstall-only');
    });
  });

  group('AdminGrantsPage', () {
    final grants = {
      'device-reinstall-only': const AdminGrant(hints: 12),
      'device-waiting-for-app': AdminGrant(hints: 40, setAt: DateTime.utc(2026, 12, 13, 8)),
      'device-already-received': AdminGrant(
        hints: 30,
        setAt: DateTime.utc(2026, 12, 12, 8),
        deliveredAt: DateTime.utc(2026, 12, 12, 9, 15),
      ),
    };

    Future<void> pump(WidgetTester tester, Locale locale) async {
      await tester.pumpWidget(
        ProviderScope(
          overrides: [adminApiProvider.overrideWithValue(_FakeAdminApi(grants))],
          child: MaterialApp(
            locale: locale,
            localizationsDelegates: AppLocalizations.localizationsDelegates,
            supportedLocales: AppLocalizations.supportedLocales,
            home: const AdminGrantsPage(),
          ),
        ),
      );
      await tester.pumpAndSettle();
    }

    testWidgets('shows whether each grant reached the app', (tester) async {
      await pump(tester, const Locale('en'));
      expect(find.text('Only on reinstall. Save it to send it to the app.'), findsOneWidget);
      expect(find.text('Waiting for the app to open'), findsOneWidget);
      expect(find.textContaining('Received '), findsOneWidget);
      expect(find.text('40  hints'), findsOneWidget);
    });

    testWidgets('says it in Vietnamese too', (tester) async {
      await pump(tester, const Locale('vi'));
      expect(find.text('Chỉ áp dụng khi cài lại. Lưu lại để gửi tới ứng dụng.'), findsOneWidget);
      expect(find.text('Đang chờ ứng dụng mở để nhận'), findsOneWidget);
      expect(find.textContaining('Đã nhận lúc '), findsOneWidget);
    });
  });
}
