import { Body, Controller, Delete, Get, Headers, Param, Patch, Post, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { readSessionToken, SessionService } from '../identity/session.service';
import { csrfMatches } from '../identity/session.service';
import { ConfigService } from '@nestjs/config';
import { CommerceService } from './commerce.service';

interface RequestLike { headers: Record<string,string|string[]|undefined>; id?: string; }
@ApiTags('Customer commerce') @ApiCookieAuth('renivetSession') @Controller()
export class CommerceController {
  constructor(private readonly service: CommerceService, private readonly sessions: SessionService, private readonly config: ConfigService) {}
  private async actor(req: RequestLike,key?:string) { const token=readSessionToken(req.headers.cookie); const session=await this.sessions.authenticate(token); if(!key||key.length>128) throw new Error('A valid idempotency key is required'); if(!csrfMatches(req.headers,this.config.get<string[]>('AUTH_ALLOWED_ORIGINS')??[],this.sessions.expectedCsrf(token!))) throw new Error('CSRF validation failed'); return {customerId:session.userId,requestId:req.id??key,idempotencyKey:key}; }
  @Get('me/addresses') @ApiOperation({operationId:'listAddresses'}) async addresses(@Req() req:RequestLike){const s=await this.sessions.authenticate(readSessionToken(req.headers.cookie));return this.service.addresses(s.userId);}
  @Post('me/addresses') @ApiHeader({name:'Idempotency-Key',required:true}) async createAddress(@Body() body:Record<string,unknown>,@Req() req:RequestLike,@Headers('Idempotency-Key') key?:string){return this.service.createAddress(body as never,await this.actor(req,key));}
  @Patch('me/addresses/:addressId') @ApiHeader({name:'If-Match',required:true}) async updateAddress(@Param('addressId') id:string,@Body() body:Record<string,unknown>,@Req() req:RequestLike,@Headers('If-Match') match?:string,@Headers('Idempotency-Key') key?:string){return this.service.updateAddress(id,body as never,Number(match),await this.actor(req,key??`address-update:${id}:${match}`));}
  @Post('me/addresses/:addressId/default') @ApiHeader({name:'If-Match',required:true}) async defaultAddress(@Param('addressId') id:string,@Req() req:RequestLike,@Headers('If-Match') match?:string,@Headers('Idempotency-Key') key?:string){return this.service.selectDefault(id,Number(match),await this.actor(req,key??`address-default:${id}:${match}`));}
  @Delete('me/addresses/:addressId') @ApiHeader({name:'If-Match',required:true}) async archive(@Param('addressId') id:string,@Req() req:RequestLike,@Headers('If-Match') match?:string,@Headers('Idempotency-Key') key?:string){return this.service.archiveAddress(id,Number(match),await this.actor(req,key??`address-archive:${id}:${match}`));}
  @Get('me/cart') @ApiOperation({operationId:'getCart'}) async cart(@Req() req:RequestLike){const s=await this.sessions.authenticate(readSessionToken(req.headers.cookie));return this.service.cart(s.userId);}
  @Post('me/cart/lines') @ApiHeader({name:'Idempotency-Key',required:true}) async add(@Body() body:{variantId?:string;quantity?:number},@Req() req:RequestLike,@Headers('Idempotency-Key') key?:string){return this.service.addLine(body,await this.actor(req,key));}
  @Patch('me/cart/lines/:lineId') @ApiHeader({name:'If-Match',required:true}) async update(@Param('lineId') id:string,@Body() body:{quantity?:number;variantId?:string},@Req() req:RequestLike,@Headers('If-Match') match?:string,@Headers('Idempotency-Key') key?:string){return this.service.updateLine(id,body,Number(match),await this.actor(req,key??`cart-update:${id}:${match}`));}
  @Delete('me/cart/lines/:lineId') @ApiHeader({name:'If-Match',required:true}) async remove(@Param('lineId') id:string,@Req() req:RequestLike,@Headers('If-Match') match?:string,@Headers('Idempotency-Key') key?:string){return this.service.removeLine(id,Number(match),await this.actor(req,key??`cart-remove:${id}:${match}`));}
  @Post('checkout/buy-now') @ApiHeader({name:'Idempotency-Key',required:true}) async buyNow(@Body() body:{variantId?:string;quantity?:number},@Req() req:RequestLike,@Headers('Idempotency-Key') key?:string){return this.service.buyNow(body,await this.actor(req,key));}
  @Post('checkout/quotes') @ApiHeader({name:'Idempotency-Key',required:true}) async quote(@Body() body:{source?:string;buyNowIntentId?:string;addressId?:string},@Req() req:RequestLike,@Headers('Idempotency-Key') key?:string){return this.service.createQuote(body,await this.actor(req,key));}
}
