import { ConflictException, ForbiddenException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Pool } from 'pg';
import { IdentityInfrastructure } from '../identity/identity-infrastructure';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
@Injectable()
export class OrdersService {
  constructor(private readonly infrastructure: IdentityInfrastructure) {}
  private pool(): Pool { if (!this.infrastructure.pool) throw new Error('Commerce database is unavailable'); return this.infrastructure.pool; }
  async customerList(customerId:string, limit=25, cursor?:string) {
    if(!UUID.test(customerId)) throw new ForbiddenException('Order access denied');
    const n=Math.min(Math.max(Number(limit)||25,1),50);
    const rows=(await this.pool().query(`SELECT id,amount_minor AS "amountMinor",currency,method,order_state AS "state",created_at AS "createdAt" FROM commerce.parent_orders WHERE customer_id=$1 AND ($2::timestamptz IS NULL OR created_at<$2) ORDER BY created_at DESC,id DESC LIMIT $3`,[customerId,cursor??null,n+1])).rows;
    return {items:rows.slice(0,n),nextCursor:rows.length>n?rows[n-1].createdAt:null};
  }
  async customerDetail(customerId:string,id:string) {
    if(!UUID.test(customerId)||!UUID.test(id)) throw new NotFoundException('Order not found');
    const order=(await this.pool().query(`SELECT id,amount_minor AS "amountMinor",currency,method,order_state AS "state",created_at AS "createdAt",cancelled_at AS "cancelledAt" FROM commerce.parent_orders WHERE id=$1 AND customer_id=$2`,[id,customerId])).rows[0];
    if(!order) throw new NotFoundException('Order not found');
    const brands=(await this.pool().query(`SELECT bo.id,bo.brand_id AS "brandId",bo.amount_minor AS "amountMinor",json_agg(json_build_object('id',ol.id,'variantId',ol.variant_id,'quantity',ol.quantity,'totalMinor',ol.total_minor,'currency',ol.currency,'snapshot',ol.line_snapshot) ORDER BY ol.id) AS lines FROM commerce.brand_orders bo LEFT JOIN commerce.order_lines ol ON ol.brand_order_id=bo.id WHERE bo.parent_id=$1 GROUP BY bo.id ORDER BY bo.id`,[id])).rows;
    const payments=(await this.pool().query(`SELECT pa.state,pa.provider,pa.amount_minor AS "amountMinor",pa.currency FROM commerce.payment_attempts pa JOIN commerce.quotes q ON q.id=pa.quote_id JOIN commerce.admission_requests ar ON ar.quote_id=q.id JOIN commerce.parent_orders po ON po.admission_id=ar.id WHERE po.id=$1`,[id])).rows;
    const refunds=(await this.pool().query(`SELECT ri.state,ri.amount_minor AS "amountMinor",ri.currency,ri.reason,ri.provider_ref AS "providerRef" FROM commerce.refund_intents ri JOIN commerce.captures c ON c.id=ri.capture_id JOIN commerce.payment_attempts pa ON pa.id=c.payment_attempt_id JOIN commerce.quotes q ON q.id=pa.quote_id JOIN commerce.admission_requests ar ON ar.quote_id=q.id JOIN commerce.parent_orders po ON po.admission_id=ar.id WHERE po.id=$1`,[id])).rows;
    return {...order,brands,payments,refunds,receipt:{orderId:order.id,totalMinor:order.amountMinor,currency:order.currency,method:order.method}};
  }
  async cancel(customerId:string,id:string,reason:string) {
    if(!UUID.test(customerId)||!UUID.test(id)||typeof reason!=='string'||reason.trim().length<3||reason.length>240) throw new UnprocessableEntityException('Invalid cancellation request');
    const requestHash=createHash('sha256').update(JSON.stringify({customerId,orderId:id,reason:reason.trim()})).digest('hex');
    return this.pool().connect().then(async c=>{try{await c.query('BEGIN');
      const row=(await c.query(`SELECT id,order_state,policy_snapshot FROM commerce.parent_orders WHERE id=$1 AND customer_id=$2 FOR UPDATE`,[id,customerId])).rows[0];
      if(!row) throw new NotFoundException('Order not found');
      if(row.policy_snapshot?.cancellationApproved!==true) throw new ConflictException('CANCELLATION_POLICY_UNAVAILABLE');
      const prior=(await c.query(`SELECT request_hash FROM commerce.order_action_audit WHERE order_id=$1 AND action='CANCEL_REQUESTED' ORDER BY created_at DESC LIMIT 1`,[id])).rows[0];
      if(prior){if(prior.request_hash!==requestHash) throw new ConflictException('CANCELLATION_REQUEST_CONFLICT'); await c.query('COMMIT'); return {orderId:id,state:row.order_state,replayed:true};}
      if(row.order_state==='CANCELLED'){await c.query('COMMIT'); return {orderId:id,state:'CANCELLED',replayed:true};}
      if(row.order_state!=='CONFIRMED') throw new ConflictException('ORDER_NOT_CANCELLABLE');
      const lines=(await c.query(`SELECT ol.id AS "checkoutLineId",ol.allocation_id AS "allocationId",ol.brand_id AS "brandId",ol.variant_id AS "variantId",ol.location_id AS "locationId",ol.quantity,s.row_version AS "expectedBalanceVersion" FROM commerce.order_lines ol JOIN commerce.brand_orders bo ON bo.id=ol.brand_order_id JOIN inventory.stock_balances s ON s.brand_id=ol.brand_id AND s.variant_id=ol.variant_id AND s.location_id=ol.location_id WHERE bo.parent_id=$1 ORDER BY ol.id`,[id])).rows;
      await c.query(`UPDATE commerce.parent_orders SET order_state='CANCEL_REQUESTED',cancellation_reason=$2 WHERE id=$1`,[id,reason.trim()]);
      await c.query(`INSERT INTO commerce.order_action_audit(order_id,actor_id,action,reason,request_hash) VALUES($1,$2,'CANCEL_REQUESTED',$3,$4)`,[id,customerId,reason.trim(),requestHash]);
      const byBrand=new Map<string,typeof lines>(); for(const line of lines){const group=byBrand.get(line.brandId)??[]; group.push(line); byBrand.set(line.brandId,group);}
      for(const [brandId,brandLines] of byBrand) await c.query(`INSERT INTO platform.outbox_events(aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key) VALUES('checkout.order',$1,'order.cancellation.requested',1,$2::jsonb,$3) ON CONFLICT DO NOTHING`,[id,JSON.stringify({orderId:id,customerId,brandId,reason:reason.trim(),requestHash,lines:brandLines}),`order-cancellation-requested:${id}:${brandId}:${requestHash}`]);
      await c.query('COMMIT'); return {orderId:id,state:'CANCEL_REQUESTED',replayed:false};}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}});
  }
  async adminList(limit=50,state?:string){const n=Math.min(Math.max(Number(limit)||50,1),100); return {items:(await this.pool().query(`SELECT id,customer_id AS "customerId",amount_minor AS "amountMinor",currency,method,order_state AS "state",created_at AS "createdAt" FROM commerce.parent_orders WHERE ($1::text IS NULL OR order_state=$1) ORDER BY created_at DESC,id DESC LIMIT $2`,[state??null,n])).rows};}
  async adminDetail(id:string){
    if(!UUID.test(id)) throw new NotFoundException('Order not found');
    const order=(await this.pool().query(`SELECT id,customer_id AS "customerId",amount_minor AS "amountMinor",currency,method,order_state AS "state",created_at AS "createdAt",cancelled_at AS "cancelledAt" FROM commerce.parent_orders WHERE id=$1`,[id])).rows[0];
    if(!order) throw new NotFoundException('Order not found');
    const brands=(await this.pool().query(`SELECT bo.id,bo.brand_id AS "brandId",bo.amount_minor AS "amountMinor",json_agg(json_build_object('id',ol.id,'variantId',ol.variant_id,'quantity',ol.quantity,'totalMinor',ol.total_minor,'currency',ol.currency,'snapshot',ol.line_snapshot,'allocationId',ol.allocation_id) ORDER BY ol.id) AS lines FROM commerce.brand_orders bo LEFT JOIN commerce.order_lines ol ON ol.brand_order_id=bo.id WHERE bo.parent_id=$1 GROUP BY bo.id ORDER BY bo.id`,[id])).rows;
    const payments=(await this.pool().query(`SELECT pa.state,pa.provider,pa.amount_minor AS "amountMinor",pa.currency FROM commerce.payment_attempts pa JOIN commerce.quotes q ON q.id=pa.quote_id JOIN commerce.admission_requests ar ON ar.quote_id=q.id JOIN commerce.parent_orders po ON po.admission_id=ar.id WHERE po.id=$1`,[id])).rows;
    const refunds=(await this.pool().query(`SELECT ri.state,ri.amount_minor AS "amountMinor",ri.currency,ri.reason,ri.provider_ref AS "providerRef" FROM commerce.refund_intents ri JOIN commerce.captures c ON c.id=ri.capture_id JOIN commerce.payment_attempts pa ON pa.id=c.payment_attempt_id JOIN commerce.quotes q ON q.id=pa.quote_id JOIN commerce.admission_requests ar ON ar.quote_id=q.id JOIN commerce.parent_orders po ON po.admission_id=ar.id WHERE po.id=$1`,[id])).rows;
    return {...order,brands,payments,refunds,receipt:{orderId:order.id,totalMinor:order.amountMinor,currency:order.currency,method:order.method}};
  }
  async brandList(brandId:string){if(!UUID.test(brandId))throw new ForbiddenException('Brand access denied'); return {items:(await this.pool().query(`SELECT po.id AS "orderId",bo.id AS "brandOrderId",bo.amount_minor AS "amountMinor",po.currency,po.method,po.order_state AS "state",po.created_at AS "createdAt" FROM commerce.brand_orders bo JOIN commerce.parent_orders po ON po.id=bo.parent_id WHERE bo.brand_id=$1 ORDER BY po.created_at DESC`,[brandId])).rows};}
  async brandDetail(brandId:string, orderId:string){
    if(!UUID.test(brandId)||!UUID.test(orderId)) throw new ForbiddenException('Brand access denied');
    const order=(await this.pool().query(`SELECT po.id AS "orderId",bo.id AS "brandOrderId",bo.brand_id AS "brandId",bo.amount_minor AS "amountMinor",po.currency,po.method,po.order_state AS "state",po.created_at AS "createdAt" FROM commerce.brand_orders bo JOIN commerce.parent_orders po ON po.id=bo.parent_id WHERE bo.brand_id=$1 AND po.id=$2`,[brandId,orderId])).rows[0];
    if(!order) throw new NotFoundException('Brand order not found');
    const lines=(await this.pool().query(`SELECT ol.id,ol.variant_id AS "variantId",ol.quantity,ol.total_minor AS "totalMinor",ol.currency,ol.line_snapshot AS "snapshot",ol.allocation_id AS "allocationId" FROM commerce.order_lines ol WHERE ol.brand_order_id=$1 ORDER BY ol.id`,[order.brandOrderId])).rows;
    const payments=(await this.pool().query(`SELECT pa.state,pa.provider,pa.amount_minor AS "amountMinor",pa.currency FROM commerce.payment_attempts pa JOIN commerce.quotes q ON q.id=pa.quote_id JOIN commerce.admission_requests ar ON ar.quote_id=q.id JOIN commerce.parent_orders po ON po.admission_id=ar.id WHERE po.id=$1`,[orderId])).rows;
    return {...order,lines,payments};
  }
  async paymentExceptions(){return {items:(await this.pool().query(`SELECT ri.id,ri.state,ri.reason,ri.amount_minor AS "amountMinor",ri.currency,ri.provider_ref AS "providerRef",ri.created_at AS "createdAt" FROM commerce.refund_intents ri WHERE ri.state IN ('UNKNOWN','RETRYABLE_FAILURE','MANUAL_RECONCILIATION') ORDER BY ri.created_at ASC`)).rows};}
  async reconcilePaymentException(id:string,state:string,providerRef?:string){
    if(!UUID.test(id)||!['CONFIRMED','UNKNOWN','RETRYABLE_FAILURE','MANUAL_RECONCILIATION'].includes(state)) throw new UnprocessableEntityException('Invalid reconciliation request');
    if(state==='CONFIRMED' && (!providerRef || providerRef.trim().length<3 || providerRef.length>160)) throw new UnprocessableEntityException('A provider reference is required to confirm a refund');
    const c=await this.pool().connect(); try{await c.query('BEGIN'); const current=(await c.query(`SELECT id,state FROM commerce.refund_intents WHERE id=$1 FOR UPDATE`,[id])).rows[0];
      if(!current) throw new NotFoundException('Payment exception not found');
      if(state==='CONFIRMED'&&!['SUBMITTED','UNKNOWN','RETRYABLE_FAILURE'].includes(current.state)) throw new ConflictException('Refund is not confirmable');
      if(state==='MANUAL_RECONCILIATION'&&!['UNKNOWN','RETRYABLE_FAILURE'].includes(current.state)) throw new ConflictException('Refund is not eligible for manual reconciliation');
      if(state==='UNKNOWN'&&current.state!=='RETRYABLE_FAILURE') throw new ConflictException('Refund is not eligible for unknown-result reconciliation');
      const updated=(await c.query(`UPDATE commerce.refund_intents SET state=$2,provider_ref=COALESCE($3,provider_ref) WHERE id=$1 RETURNING id,state,reason,amount_minor AS "amountMinor",currency,provider_ref AS "providerRef"`,[id,state,providerRef?.trim()||null])).rows[0]; await c.query('COMMIT'); return {item:updated};
    }catch(err){await c.query('ROLLBACK');throw err;}finally{c.release();}
  }
  async journals(){return {items:(await this.pool().query(`SELECT j.id,j.effect_key AS "effectKey",j.currency,j.created_at AS "createdAt",COALESCE(sum(e.amount_minor) FILTER(WHERE e.side='DEBIT'),0) AS debits,COALESCE(sum(e.amount_minor) FILTER(WHERE e.side='CREDIT'),0) AS credits FROM commerce.journals j LEFT JOIN commerce.journal_entries e ON e.journal_id=j.id GROUP BY j.id ORDER BY j.created_at DESC`)).rows};}
}


