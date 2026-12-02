import { Controller, Get, Param, Post, Query, Req, Body, UseGuards } from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { readSessionToken, SessionService } from '../identity/session.service';
import { PlatformPermissionGuard, RequirePlatformAdminPermission } from '../access/platform-permission.guard';
import { BrandAccessGuard, BrandAccessRequest, RequireBrandPermission } from '../access/brand-access.guard';
import { OrdersService } from './orders.service';
type RequestLike={headers:Record<string,string|string[]|undefined>;id?:string;platformPermission?:{userId:string}};
@ApiTags('Orders') @ApiCookieAuth('renivetSession') @Controller()
export class OrdersController {
 constructor(private readonly orders:OrdersService,private readonly sessions:SessionService){}
 private async customer(req:RequestLike){const s=await this.sessions.authenticate(readSessionToken(req.headers.cookie));return s.userId;}
 @Get('me/orders') @ApiOperation({operationId:'listOrders'}) async list(@Req() req:RequestLike,@Query('limit') limit?:string,@Query('cursor') cursor?:string){return this.orders.customerList(await this.customer(req),Number(limit),cursor);}
 @Get('me/orders/:orderId') @ApiOperation({operationId:'getOrder'}) async detail(@Req() req:RequestLike,@Param('orderId') id:string){return this.orders.customerDetail(await this.customer(req),id);}
 @Post('me/orders/:orderId/cancellation-requests') @ApiOperation({operationId:'requestCancel'}) async cancel(@Req() req:RequestLike,@Param('orderId') id:string,@Body() body:{reason?:string}){const customer=await this.customer(req);return this.orders.cancel(customer,id,body?.reason??'');}
 @Get('brands/:brandId/orders') @UseGuards(BrandAccessGuard) @RequireBrandPermission('orders.read') @ApiOperation({operationId:'listBrandOrders'}) async brand(@Req() req:BrandAccessRequest){return this.orders.brandList(req.brandAccess!.brandId);}
 @Get('brands/:brandId/orders/:orderId') @UseGuards(BrandAccessGuard) @RequireBrandPermission('orders.read') @ApiOperation({operationId:'getBrandOrder'}) async brandDetail(@Req() req:BrandAccessRequest,@Param('orderId') orderId:string){return this.orders.brandDetail(req.brandAccess!.brandId,orderId);}
 @Get('admin/orders') @UseGuards(PlatformPermissionGuard) @RequirePlatformAdminPermission('orders.view') @ApiOperation({operationId:'listAdminOrders'}) async admin(@Query('limit') limit?:string,@Query('state') state?:string){return this.orders.adminList(Number(limit),state);}
 @Get('admin/orders/:orderId') @UseGuards(PlatformPermissionGuard) @RequirePlatformAdminPermission('orders.view') @ApiOperation({operationId:'getAdminOrder'}) async adminDetail(@Param('orderId') id:string){return this.orders.adminDetail(id);}
 @Get('admin/payment-exceptions') @UseGuards(PlatformPermissionGuard) @RequirePlatformAdminPermission('payments.exceptions.view') @ApiOperation({operationId:'listPaymentExceptions'}) async exceptions(){return this.orders.paymentExceptions();}
 @Post('admin/payment-exceptions/:refundId/reconcile') @UseGuards(PlatformPermissionGuard) @RequirePlatformAdminPermission('payments.exceptions.reconcile') @ApiOperation({operationId:'reconcilePaymentException'}) async reconcile(@Param('refundId') refundId:string,@Body() body:{state?:string;providerRef?:string}){return this.orders.reconcilePaymentException(refundId,body?.state??'',body?.providerRef);}
 @Get('admin/journals') @UseGuards(PlatformPermissionGuard) @RequirePlatformAdminPermission('journals.view') @ApiOperation({operationId:'listJournals'}) async journals(){return this.orders.journals();}
}

