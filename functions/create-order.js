
export default async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(204).send("");
  }

  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      message: "Method not allowed"
    });
  }

  const GRAPHQL_URL = process.env.NHOST_GRAPHQL_URL;
  const ADMIN_SECRET = process.env.NHOST_ADMIN_SECRET;

  if (!GRAPHQL_URL || !ADMIN_SECRET) {
    return res.status(500).json({
      success: false,
      message: "Server configuration error"
    });
  }

  const graphql = async (query, variables = {}) => {
    const response = await fetch(GRAPHQL_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-hasura-admin-secret": ADMIN_SECRET
      },
      body: JSON.stringify({ query, variables })
    });

    const result = await response.json();

    if (!response.ok || result.errors) {
      throw new Error("Database operation failed");
    }

    return result.data;
  };

  try {
    const {
      full_name,
      phone,
      items,
      payment_method,
      notes
    } = req.body || {};

    if (
      typeof full_name !== "string" ||
      !full_name.trim() ||
      typeof phone !== "string" ||
      !phone.trim() ||
      !Array.isArray(items) ||
      items.length === 0
    ) {
      return res.status(400).json({
        success: false,
        message: "يرجى إدخال الاسم ورقم الهاتف والمنتجات"
      });
    }

    if (
      !["cash", "bank_transfer"].includes(payment_method)
    ) {
      return res.status(400).json({
        success: false,
        message: "طريقة الدفع غير صحيحة"
      });
    }

    // التحقق من المنتجات والكميات
    const quantities = new Map();

    for (const item of items) {
      const id = String(item.product_id || "");
      const quantity = Number(item.quantity);

      if (
        !/^[0-9a-f-]{36}$/i.test(id) ||
        !Number.isInteger(quantity) ||
        quantity < 1 ||
        quantity > 100
      ) {
        return res.status(400).json({
          success: false,
          message: "بيانات المنتجات غير صحيحة"
        });
      }

      quantities.set(id, (quantities.get(id) || 0) + quantity);
    }

    const productIds = [...quantities.keys()];

    const productsData = await graphql(
      `query GetProducts($ids: [uuid!]!) {
        products(
          where: {
            id: { _in: $ids }
            is_active: { _eq: true }
          }
        ) {
          id
          name
          price
          stock_quantity
        }
      }`,
      { ids: productIds }
    );

    const products = productsData.products || [];

    if (products.length !== productIds.length) {
      return res.status(400).json({
        success: false,
        message: "بعض المنتجات غير متاحة حالياً"
      });
    }

    let total = 0;
    const orderItems = [];

    for (const product of products) {
      const quantity = quantities.get(product.id);
      const price = Number(product.price);
      const stock = Number(product.stock_quantity);

      if (
        !Number.isFinite(price) ||
        price < 0 ||
        !Number.isFinite(stock) ||
        stock < quantity
      ) {
        return res.status(400).json({
          success: false,
          message: `الكمية المطلوبة غير متوفرة للمنتج: ${product.name}`
        });
      }

      const subtotal = price * quantity;
      total += subtotal;

      orderItems.push({
        product_id: product.id,
        product_name: product.name,
        quantity,
        unit_price: price,
        subtotal
      });
    }

    // تحديث بيانات العميل أو إنشاء عميل جديد
    const customerData = await graphql(
      `mutation SaveCustomer(
        $name: String!,
        $phone: String!
      ) {
        insert_customers_one(
          object: {
            full_name: $name,
            phone: $phone
          },
          on_conflict: {
            constraint: customers_phone_unique,
            update_columns: [full_name]
          }
        ) {
          id
        }
      }`,
      {
        name: full_name.trim(),
        phone: phone.trim()
      }
    );

    const customerId = customerData.insert_customers_one.id;

    // رقم طلب فريد تقريباً، مع قيد التفرد في قاعدة البيانات
    const orderNumber =
      Date.now() * 100 + Math.floor(Math.random() * 100);

    // إنشاء الطلب وبنوده في قاعدة البيانات
    const orderData = await graphql(
      `mutation CreateOrder(
        $customer_id: uuid!,
        $order_number: bigint!,
        $total: numeric!,
        $payment_method: String!,
        $notes: String!,
        $items: [order_items_insert_input!]!
      ) {
        insert_orders_one(
          object: {
            customer_id: $customer_id,
            order_number: $order_number,
            status: "pending",
            delivery_method: "pickup",
            delivery_fee: 0,
            total_amount: $total,
            payment_method: $payment_method,
            payment_status: "unpaid",
            notes: $notes,
            order_items: {
              data: $items
            }
          }
        ) {
          id
          order_number
          total_amount
          created_at
        }
      }`,
      {
        customer_id: customerId,
        order_number: String(orderNumber),
        total,
        payment_method,
        notes: typeof notes === "string" ? notes.trim() : "",
        items: orderItems
      }
    );

    const order = orderData.insert_orders_one;

    return res.status(201).json({
      success: true,
      message: "تم تسجيل طلبك بنجاح",
      order: {
        id: order.id,
        order_number: order.order_number,
        total_amount: order.total_amount,
        created_at: order.created_at
      }
    });

  } catch (error) {
    console.error("Create order error:", error);

    return res.status(500).json({
      success: false,
      message: "تعذر تسجيل الطلب حالياً. يرجى المحاولة لاحقاً."
    });
  }
};
