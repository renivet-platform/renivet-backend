import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiExtension, ApiOperation, ApiParam, ApiQuery, ApiTags } from '@nestjs/swagger';
import { StorefrontCatalogService } from './storefront-catalog.service';

@ApiTags('Storefront')
@Controller('storefront')
export class StorefrontCatalogController {
  constructor(private readonly catalog: StorefrontCatalogService) {}

  @Get('categories')
  @ApiExtension('x-renivet-implementation-wave', 'W3')
  @ApiOperation({ operationId: 'listCategories', summary: 'List active public catalogue categories' })
  async categories() { return this.catalog.categories(); }

  @Get('products')
  @ApiExtension('x-renivet-implementation-wave', 'W3')
  @ApiQuery({ name: 'q', required: false }) @ApiQuery({ name: 'categoryId', required: false }) @ApiQuery({ name: 'brandId', required: false }) @ApiQuery({ name: 'size', required: false }) @ApiQuery({ name: 'colour', required: false }) @ApiQuery({ name: 'color', required: false }) @ApiQuery({ name: 'minPrice', required: false }) @ApiQuery({ name: 'maxPrice', required: false }) @ApiQuery({ name: 'sustainability', required: false }) @ApiQuery({ name: 'sort', required: false }) @ApiQuery({ name: 'limit', required: false }) @ApiQuery({ name: 'cursor', required: false })
  @ApiOperation({ operationId: 'searchProducts', summary: 'Search published catalogue products with bounded filters' })
  async search(@Query() query: { q?: string; categoryId?: string; brandId?: string; size?: string; colour?: string; color?: string; minPrice?: string; maxPrice?: string; sustainability?: string; sort?: string; limit?: string; cursor?: string }) { return this.catalog.search(query); }

  @Get('products/:productId')
  @ApiExtension('x-renivet-implementation-wave', 'W3')
  @ApiParam({ name: 'productId', format: 'uuid' })
  @ApiQuery({ name: 'variantId', required: false, format: 'uuid' })
  @ApiOperation({ operationId: 'getProduct', summary: 'Read a published product detail and safe media' })
  async product(@Param('productId') productId: string, @Query('variantId') variantId?: string) { return this.catalog.product(productId, variantId); }
}
