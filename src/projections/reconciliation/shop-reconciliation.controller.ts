import { Body, Controller, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { Roles } from '../../common/decorators/roles.decorator';
import { ShopReconciliationService } from './shop-reconciliation.service';
import {
  BatchReconciliationResult,
  ReconcileBatchRequestDto,
  ReconcilePendingRequestDto,
  ShopReconciliationResult,
} from './dto/reconciliation.dto';

@Controller('admin/catalog/reconciliation')
@Roles('CATALOG_ADMIN', 'SUPER_ADMIN')
export class ShopReconciliationController {
  constructor(private readonly reconciliationService: ShopReconciliationService) {}

  @Post('shops/:shopId')
  @HttpCode(HttpStatus.OK)
  async reconcileSingleShop(@Param('shopId') shopId: string): Promise<ShopReconciliationResult> {
    return this.reconciliationService.reconcileShop(shopId);
  }

  @Post('batch')
  @HttpCode(HttpStatus.OK)
  async reconcileBatch(@Body() dto: ReconcileBatchRequestDto): Promise<BatchReconciliationResult> {
    return this.reconciliationService.reconcileBatch(dto.shop_ids);
  }

  @Post('pending')
  @HttpCode(HttpStatus.OK)
  async reconcilePending(
    @Query() query: ReconcilePendingRequestDto,
  ): Promise<BatchReconciliationResult> {
    const limit = query.limit ? Number(query.limit) : undefined;
    return this.reconciliationService.reconcilePendingSnapshots({ limit });
  }
}
