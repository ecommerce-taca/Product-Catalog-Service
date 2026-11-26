import { Test, TestingModule } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { ClientSession } from 'mongoose';
import { ShopSnapshotRepository } from '../../src/projections/repositories/shop-snapshot.repository';
import {
  KycStatus,
  ShopSnapshot,
  ShopStatus,
} from '../../src/database/schemas/shop-snapshot.schema';

describe('ShopSnapshotRepository', () => {
  let repository: ShopSnapshotRepository;
  let mockModel: any;
  let mockSession: ClientSession;

  const mockShopId = '01912f30-7a1b-7c12-9c55-8b1c34a6d920';

  beforeEach(async () => {
    mockSession = {} as ClientSession;

    mockModel = jest.fn().mockImplementation((data) => ({
      ...data,
      save: jest.fn().mockResolvedValue({ ...data, _id: data._id || data.shop_id }),
    }));

    mockModel.findOne = jest.fn();
    mockModel.find = jest.fn();
    mockModel.findOneAndUpdate = jest.fn();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ShopSnapshotRepository,
        {
          provide: getModelToken(ShopSnapshot.name),
          useValue: mockModel,
        },
      ],
    }).compile();

    repository = module.get<ShopSnapshotRepository>(ShopSnapshotRepository);
  });

  describe('findByShopId', () => {
    it('should query by shop_id and return document with session', async () => {
      const mockResult = { _id: mockShopId, shop_id: mockShopId, name: 'Shop Test' };
      const execMock = jest.fn().mockResolvedValue(mockResult);
      const sessionMock = jest.fn().mockReturnValue({ exec: execMock });
      (mockModel.findOne as jest.Mock).mockReturnValue({
        session: sessionMock,
        exec: execMock,
      });

      const result = await repository.findByShopId(mockShopId, mockSession);

      expect(mockModel.findOne).toHaveBeenCalledWith({ shop_id: mockShopId });
      expect(sessionMock).toHaveBeenCalledWith(mockSession);
      expect(result).toEqual(mockResult);
    });

    it('should return null if shop_id not found without session', async () => {
      const execMock = jest.fn().mockResolvedValue(null);
      (mockModel.findOne as jest.Mock).mockReturnValue({ exec: execMock });

      const result = await repository.findByShopId(mockShopId);

      expect(mockModel.findOne).toHaveBeenCalledWith({ shop_id: mockShopId });
      expect(result).toBeNull();
    });
  });

  describe('findByShopIds', () => {
    it('should query by multiple shop_ids and return array', async () => {
      const mockResults = [{ _id: mockShopId, shop_id: mockShopId }];
      const execMock = jest.fn().mockResolvedValue(mockResults);
      const sessionMock = jest.fn().mockReturnValue({ exec: execMock });
      (mockModel.find as jest.Mock).mockReturnValue({
        session: sessionMock,
        exec: execMock,
      });

      const result = await repository.findByShopIds([mockShopId], mockSession);

      expect(mockModel.find).toHaveBeenCalledWith({ shop_id: { $in: [mockShopId] } });
      expect(sessionMock).toHaveBeenCalledWith(mockSession);
      expect(result).toEqual(mockResults);
    });

    it('should return empty array for empty shopIds', async () => {
      const result = await repository.findByShopIds([]);
      expect(result).toEqual([]);
      expect(mockModel.find).not.toHaveBeenCalled();
    });
  });

  describe('createSnapshot', () => {
    it('should instantiate model and call save with session', async () => {
      const snapshotData: Partial<ShopSnapshot> = {
        shop_id: mockShopId,
        name: null,
        slug: null,
        shop_status: ShopStatus.DRAFT,
        kyc_status: KycStatus.DRAFT,
        is_profile_complete: false,
        _cas_version: 1,
      };

      const result = await repository.createSnapshot(snapshotData, mockSession);

      expect(result._id).toBe(mockShopId);
      expect(result.shop_id).toBe(mockShopId);
    });

    it('should throw an error if shop_id is missing', async () => {
      await expect(repository.createSnapshot({ name: 'No ID' })).rejects.toThrow(
        'shop_id is required for createSnapshot',
      );
    });
  });

  describe('casUpdate & updateWithCas', () => {
    it('should call findOneAndUpdate with _cas_version and return updated doc', async () => {
      const updatedDoc = {
        _id: mockShopId,
        shop_id: mockShopId,
        _cas_version: 2,
        name: 'Updated Store',
      };
      const execMock = jest.fn().mockResolvedValue(updatedDoc);
      const sessionMock = jest.fn().mockReturnValue({ exec: execMock });
      (mockModel.findOneAndUpdate as jest.Mock).mockReturnValue({
        session: sessionMock,
        exec: execMock,
      });

      const result = await repository.casUpdate(
        { shop_id: mockShopId, _cas_version: 1 },
        { $set: { name: 'Updated Store', _cas_version: 2 } },
        mockSession,
      );

      expect(mockModel.findOneAndUpdate).toHaveBeenCalledWith(
        { shop_id: mockShopId, _cas_version: 1 },
        { $set: { name: 'Updated Store', _cas_version: 2 } },
        { new: true, runValidators: true },
      );
      expect(sessionMock).toHaveBeenCalledWith(mockSession);
      expect(result).toEqual(updatedDoc);
    });

    it('Task 2.2.3.2 / Requirement 9 - Legacy document thiếu _cas_version: should query $or exists:false / null when _cas_version is null or undefined', async () => {
      const updatedDoc = {
        _id: mockShopId,
        shop_id: mockShopId,
        _cas_version: 1,
        name: 'Modernized Legacy Store',
      };
      const execMock = jest.fn().mockResolvedValue(updatedDoc);
      const sessionMock = jest.fn().mockReturnValue({ exec: execMock });
      (mockModel.findOneAndUpdate as jest.Mock).mockReturnValue({
        session: sessionMock,
        exec: execMock,
      });

      const result = await repository.casUpdate(
        { shop_id: mockShopId, _cas_version: null },
        { $set: { name: 'Modernized Legacy Store', _cas_version: 1 } },
        mockSession,
      );

      expect(mockModel.findOneAndUpdate).toHaveBeenCalledWith(
        {
          shop_id: mockShopId,
          $or: [{ _cas_version: { $exists: false } }, { _cas_version: null }],
        },
        { $set: { name: 'Modernized Legacy Store', _cas_version: 1 } },
        { new: true, runValidators: true },
      );
      expect(sessionMock).toHaveBeenCalledWith(mockSession);
      expect(result).toEqual(updatedDoc);
    });

    it('should return null when CAS version mismatches', async () => {
      const execMock = jest.fn().mockResolvedValue(null);
      (mockModel.findOneAndUpdate as jest.Mock).mockReturnValue({
        session: jest.fn().mockReturnValue({ exec: execMock }),
        exec: execMock,
      });

      const result = await repository.updateWithCas(
        { shop_id: mockShopId, _cas_version: 1 },
        { $set: { name: 'Conflict Store' } },
        mockSession,
      );

      expect(result).toBeNull();
    });
  });

  describe('upsertSnapshot', () => {
    it('should call findOneAndUpdate with upsert: true', async () => {
      const snapshotData: Partial<ShopSnapshot> = {
        shop_id: mockShopId,
        name: 'Cool Shop',
        slug: 'cool-shop',
        shop_status: ShopStatus.ACTIVE,
        kyc_status: KycStatus.APPROVED,
        profile_version: BigInt(2),
        updated_at: new Date(),
      };

      const mockSaved = { ...snapshotData, _id: mockShopId };
      const execMock = jest.fn().mockResolvedValue(mockSaved);
      const sessionMock = jest.fn().mockReturnValue({ exec: execMock });
      (mockModel.findOneAndUpdate as jest.Mock).mockReturnValue({
        session: sessionMock,
        exec: execMock,
      });

      const result = await repository.upsertSnapshot(snapshotData, mockSession);

      expect(mockModel.findOneAndUpdate).toHaveBeenCalledWith(
        { shop_id: mockShopId },
        {
          $set: {
            ...snapshotData,
            _id: mockShopId,
            shop_id: mockShopId,
          },
        },
        { upsert: true, new: true, runValidators: true },
      );
      expect(sessionMock).toHaveBeenCalledWith(mockSession);
      expect(result).toEqual(mockSaved);
    });

    it('should throw an error if shop_id and _id are missing', async () => {
      await expect(repository.upsertSnapshot({ name: 'Invalid' })).rejects.toThrow(
        'shop_id is required for upsertSnapshot',
      );
    });
  });

  describe('findByKycConflict', () => {
    it('should query snapshots with kyc_conflict = true to support reconciliation queries', async () => {
      const mockConflictDocs = [
        {
          _id: mockShopId,
          shop_id: mockShopId,
          kyc_conflict: true,
          kyc_conflict_reason: 'Diff cases',
        },
      ];
      const execMock = jest.fn().mockResolvedValue(mockConflictDocs);
      const sessionMock = jest.fn().mockReturnValue({ exec: execMock });
      (mockModel.find as jest.Mock).mockReturnValue({
        session: sessionMock,
        exec: execMock,
      });

      const result = await repository.findByKycConflict(true, mockSession);

      expect(mockModel.find).toHaveBeenCalledWith({ kyc_conflict: true });
      expect(sessionMock).toHaveBeenCalledWith(mockSession);
      expect(result).toEqual(mockConflictDocs);
    });
  });
});
