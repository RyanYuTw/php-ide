<?php

namespace Legacy\Billing {
    class Invoice
    {
        public function total(): float
        {
            return 0.0;
        }
    }
}

namespace Legacy\Shipping {
    class Parcel
    {
        public function weight(): float
        {
            return 0.0;
        }
    }
}
