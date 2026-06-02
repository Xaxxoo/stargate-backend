import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AppModule } from '../../src/app.module';
import { ComplianceService } from '../../src/compliance/compliance.service';
import { MerchantsService } from '../../src/merchants/merchants.service';
import { Pool } from 'pg';

describe('Compliance document upload (e2e)', () => {
  let app: INestApplication;
  let complianceService: ComplianceService;
  let merchantsService: MerchantsService;
  let pool: Pool;
  let merchantId: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    await app.init();

    complianceService = moduleFixture.get<ComplianceService>(ComplianceService);
    merchantsService = moduleFixture.get<MerchantsService>(MerchantsService);
    pool = moduleFixture.get<Pool>('DATABASE_POOL');
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    const result = await pool.query(
      `INSERT INTO merchants (email, password_hash, name, status)
       VALUES ($1, $2, $3, 'active')
       RETURNING id`,
      [`compliance-e2e-${Date.now()}@test.com`, 'hash', 'Compliance Test Merchant'],
    );
    merchantId = result.rows[0].id;
  });

  afterEach(async () => {
    if (merchantId) {
      await pool.query('DELETE FROM kyc_documents WHERE merchant_id = $1', [merchantId]);
      await pool.query('DELETE FROM merchants WHERE id = $1', [merchantId]);
    }
  });

  describe('POST /compliance/documents', () => {
    it('records a kyc_documents row and returns a presigned upload URL', async () => {
      const result = await complianceService.uploadDocument(merchantId, {
        document_type: 'passport',
        file_name: 'passport.pdf',
      });

      expect(result.id).toBeDefined();
      expect(result.document_type).toBe('passport');
      expect(result.file_name).toBe('passport.pdf');
      expect(result.status).toBe('pending');
      expect(result.upload_url).toMatch(/^https:\/\/.+\.s3\..+\.amazonaws\.com\/kyc\//);

      const dbRow = await pool.query(
        `SELECT * FROM kyc_documents WHERE merchant_id = $1 AND id = $2`,
        [merchantId, result.id],
      );
      expect(dbRow.rows).toHaveLength(1);
      expect(dbRow.rows[0].document_type).toBe('passport');
      expect(dbRow.rows[0].file_name).toBe('passport.pdf');
    });

    it('accepts all supported document types', async () => {
      const types = ['passport', 'drivers_license', 'national_id', 'utility_bill', 'bank_statement'] as const;

      for (const document_type of types) {
        const result = await complianceService.uploadDocument(merchantId, {
          document_type,
          file_name: `${document_type}.pdf`,
        });
        expect(result.document_type).toBe(document_type);
        expect(result.status).toBe('pending');
      }

      const dbCount = await pool.query(
        `SELECT COUNT(*) AS count FROM kyc_documents WHERE merchant_id = $1`,
        [merchantId],
      );
      expect(Number(dbCount.rows[0].count)).toBe(types.length);
    });

    it('rejects an unsupported document_type', async () => {
      await expect(
        complianceService.uploadDocument(merchantId, { document_type: 'selfie', file_name: 'me.jpg' }),
      ).rejects.toThrow();
    });

    it('rejects a missing file_name', async () => {
      await expect(
        complianceService.uploadDocument(merchantId, { document_type: 'passport' }),
      ).rejects.toThrow();
    });
  });

  describe('merchant KYC status update after document review', () => {
    it('sets kyc_status to approved and records kyb_verified_at', async () => {
      await complianceService.uploadDocument(merchantId, {
        document_type: 'national_id',
        file_name: 'national_id.pdf',
      });

      const updated = await merchantsService.updateKycStatus(merchantId, 'approved');

      expect(updated.kyc_status).toBe('approved');
      expect(updated.kyb_verified_at).not.toBeNull();

      const dbRow = await pool.query(
        `SELECT kyc_status, kyb_verified_at FROM merchants WHERE id = $1`,
        [merchantId],
      );
      expect(dbRow.rows[0].kyc_status).toBe('approved');
      expect(dbRow.rows[0].kyb_verified_at).not.toBeNull();
    });

    it('sets kyc_status to rejected and clears kyb_verified_at', async () => {
      await merchantsService.updateKycStatus(merchantId, 'approved');
      const updated = await merchantsService.updateKycStatus(merchantId, 'rejected');

      expect(updated.kyc_status).toBe('rejected');
      expect(updated.kyb_verified_at).toBeNull();

      const dbRow = await pool.query(
        `SELECT kyc_status, kyb_verified_at FROM merchants WHERE id = $1`,
        [merchantId],
      );
      expect(dbRow.rows[0].kyc_status).toBe('rejected');
      expect(dbRow.rows[0].kyb_verified_at).toBeNull();
    });
  });
});
