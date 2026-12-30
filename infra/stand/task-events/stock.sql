-- Stand only. psql -v tenant=acme. The owner installs the trigger, not the relay.
CREATE FUNCTION mb_tasks.stock_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.sku = OLD.sku AND NEW.warehouse = OLD.warehouse AND NEW.qty = OLD.qty THEN
    RETURN NULL;
  END IF;
  IF (TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.sku <> NEW.sku))
     AND OLD.sku ~ '^[a-zA-Z0-9_.:-]{1,100}$' THEN
    INSERT INTO mb_tasks.outbox(tenant,source,object_key) VALUES (TG_ARGV[0],'warehouse',OLD.sku);
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.sku ~ '^[a-zA-Z0-9_.:-]{1,100}$' THEN
    INSERT INTO mb_tasks.outbox(tenant,source,object_key) VALUES (TG_ARGV[0],'warehouse',NEW.sku);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION mb_tasks.stock_changed() FROM PUBLIC;
CREATE TRIGGER mb_stock_events AFTER INSERT OR UPDATE OR DELETE ON erp.stock
  FOR EACH ROW EXECUTE FUNCTION mb_tasks.stock_changed(:'tenant');
